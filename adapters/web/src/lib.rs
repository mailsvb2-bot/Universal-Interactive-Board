//! Browser ABI: one canonical board and input engine. JS only transports bytes and renders.
use std::cell::RefCell;
use uib_board::coordinates::Viewport;
use uib_board::ink::InkProfile;
use uib_board::input::{InputEngine, Sample};
use uib_board::input_profile::{Calibration, Device, InputProfile, Tool};
use uib_board::pages::{PageEdit, FIRST_PAGE};
use uib_board::preview::Previews;
use uib_board::protocol::Message;
use uib_board::resource::{Governor, Profile, Thermal};
use uib_board::{Board, Point, Stroke};

const MAX_BUFFER: usize = 300_000;

#[derive(Default)]
struct State {
    board: Board,
    display_snapshot: Vec<Stroke>,
    governor: Governor,
    page: u128,
    input: InputEngine,
    staged: Option<(u64, Stroke)>,
    buffer: Vec<u8>,
    remote: Previews,
    sent_points: usize,
    sequence: u32,
    profile: InputProfile,
    staged_edit: Option<uib_board::edit::Edit>,
    eraser_hits: Vec<(u128, u32)>,
    eraser_projection: Option<Vec<Stroke>>,
    staged_eraser: Vec<uib_board::edit::Edit>,
    author: u128,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// The browser supplies an explicit user profile; no invented thermal sensor.
#[no_mangle]
pub extern "C" fn configure_resources(low: u32) -> i32 {
    let profile = match low {
        0 => Profile::Balanced,
        1 => Profile::UltraLowPower,
        _ => return -1,
    };
    STATE.with_borrow_mut(|state| state.governor.configure(profile, Thermal::Unknown));
    0
}

#[no_mangle]
pub extern "C" fn resource_render_fps() -> u32 {
    STATE.with_borrow(|state| u32::from(state.governor.budget().render_fps))
}

#[no_mangle]
pub extern "C" fn resource_replay_packets() -> u32 {
    STATE.with_borrow(|state| state.governor.budget().replay_packets as u32)
}

fn sample(pointer: u32, x: f64, y: f64, time: f64) -> Option<Sample> {
    if !(0.0..=1e15).contains(&time) {
        return None;
    }
    Some(Sample {
        pointer: u64::from(pointer),
        screen: Point { x, y },
        time_us: (time * 1000.0) as u64,
    })
}

#[no_mangle]
pub extern "C" fn buffer(size: u32) -> u32 {
    if size as usize > MAX_BUFFER {
        return 0;
    }
    STATE.with_borrow_mut(|state| {
        state.buffer.resize(size as usize, 0);
        state.buffer.as_mut_ptr() as usize as u32
    })
}

#[no_mangle]
pub extern "C" fn begin(
    pointer: u32,
    x: f64,
    y: f64,
    time: f64,
    id_hi: u64,
    id_lo: u64,
    color: u32,
    width: f64,
    origin_x: f64,
    origin_y: f64,
    scale: f64,
) -> i32 {
    let Some(sample) = sample(pointer, x, y, time) else {
        return -1;
    };
    let Some(viewport) = Viewport::new(
        Point {
            x: origin_x,
            y: origin_y,
        },
        scale,
        Point { x: 0.0, y: 0.0 },
    ) else {
        return -1;
    };
    STATE.with_borrow_mut(|state| {
        let id = (u128::from(id_hi) << 64) | u128::from(id_lo);
        if state.staged.is_some() || state.board.stroke(id).is_some() {
            return -1;
        }
        if state
            .input
            .begin_profile(
                sample,
                viewport,
                id,
                (color.to_be_bytes(), width),
                state.profile,
            )
            .is_ok()
        {
            state.sent_points = 0;
            state.sequence = 0;
            0
        } else {
            -1
        }
    })
}

/// Packed little-endian triples x/y/time, 24 bytes each. A failed batch reports accepted count.
#[no_mangle]
pub extern "C" fn append_batch(pointer: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some() || !state.buffer.len().is_multiple_of(24) {
            return -1;
        }
        let mut accepted = 0;
        for item in state.buffer.as_chunks::<24>().0 {
            let x = f64::from_le_bytes(item[..8].try_into().unwrap());
            let y = f64::from_le_bytes(item[8..16].try_into().unwrap());
            let time = f64::from_le_bytes(item[16..].try_into().unwrap());
            let Some(sample) = sample(pointer, x, y, time) else {
                break;
            };
            if state.input.append(sample).is_err() {
                break;
            }
            accepted += 1;
        }
        accepted
    })
}

#[no_mangle]
pub extern "C" fn prepare(pointer: u32, smoothing: f64) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some() {
            return -1;
        }
        let Some(profile) = InkProfile::new(smoothing) else {
            return -1;
        };
        let Ok(stroke) = state.input.prepare(u64::from(pointer), profile) else {
            return -1;
        };
        let page = state.page.max(FIRST_PAGE);
        if state.board.validate_page_stroke(page, &stroke).is_err() {
            return -1;
        }
        let message = if page == FIRST_PAGE {
            Message::Stroke {
                room: 1,
                stroke: stroke.clone(),
            }
        } else {
            Message::PageStroke {
                room: 1,
                page,
                stroke: stroke.clone(),
            }
        };
        let Ok(packet) = message.encode() else {
            return -1;
        };
        state.buffer = packet;
        state.staged = Some((u64::from(pointer), stroke));
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn data_ptr() -> u32 {
    STATE.with_borrow(|state| state.buffer.as_ptr() as usize as u32)
}

/// Propose a canonical replacement for a freshly committed original stroke.
/// This does not mutate the board or reserve a new state owner.
#[no_mangle]
pub extern "C" fn recognize_stroke(target_hi: u64, target_lo: u64, id_hi: u64, id_lo: u64) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || state.input.preview().is_some()
            || !state.staged_eraser.is_empty()
        {
            return -1;
        }
        let target = (u128::from(target_hi) << 64) | u128::from(target_lo);
        let id = (u128::from(id_hi) << 64) | u128::from(id_lo);
        let Some(source) = state.board.stroke(target) else {
            return -1;
        };
        if state.board.winner(target).is_some() || !state.board.on_active_page(target) {
            return 0;
        }
        let Some(points) = uib_board::recognition::recognize(&source.points) else {
            return 0;
        };
        if points == source.points {
            return 0;
        }
        let stroke = Stroke {
            id,
            points,
            rgba: source.rgba,
            width: source.width,
        };
        let page = state.board.stroke_page(target);
        if state.board.validate_page_stroke(page, &stroke).is_err() {
            return -1;
        }
        let message = if page == FIRST_PAGE {
            Message::Stroke { room: 1, stroke }
        } else {
            Message::PageStroke {
                room: 1,
                page,
                stroke,
            }
        };
        let Ok(packet) = message.encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

/// Called only after IndexedDB transaction completion. Failure keeps the active stroke.
#[no_mangle]
pub extern "C" fn confirm() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some((pointer, stroke)) = state.staged.take() else {
            return -1;
        };
        if state
            .board
            .apply_page_stroke(state.page.max(FIRST_PAGE), stroke)
            .is_err()
        {
            return -1;
        }
        if state.input.cancel(pointer).is_ok() {
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn abort_storage() {
    STATE.with_borrow_mut(|state| {
        state.staged = None;
    });
}

#[no_mangle]
pub extern "C" fn cancel(pointer: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some() {
            return -1;
        }
        if state.input.cancel(u64::from(pointer)).is_ok() {
            0
        } else {
            -1
        }
    })
}

/// Restore a persisted packet through the same canonical validation.
#[no_mangle]
pub extern "C" fn restore() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || !state.eraser_hits.is_empty()
        {
            return -1;
        }
        let message = Message::decode(&state.buffer);
        if let Ok(Message::InkReplacement {
            room: 1,
            texts,
            hides,
        }) = message
        {
            return if state.board.apply_ink_replacement(&texts, &hides).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Text { room: 1, edit }) = message {
            return if state.board.apply_text(edit).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Page { room: 1, edit }) = message {
            return if state.board.apply_page(edit).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::PageStroke {
            room: 1,
            page,
            stroke,
        }) = message
        {
            let id = stroke.id;
            return if state.board.apply_page_stroke(page, stroke).is_ok() {
                state.remote.finish_id(id);
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Edit { room: 1, edit }) = message {
            return if state.board.apply_edit(edit).is_ok() {
                0
            } else {
                -1
            };
        }
        let Ok(Message::Stroke { room: 1, stroke }) = message else {
            return -1;
        };
        let id = stroke.id;
        if state.board.apply_page_stroke(FIRST_PAGE, stroke).is_ok() {
            state.remote.finish_id(id);
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn stroke_count() -> u32 {
    STATE.with_borrow(|state| state.board.strokes().count() as u32)
}

/// Render snapshot of a canonical stroke, or active preview when index == count.
#[no_mangle]
pub extern "C" fn render_stroke(index: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        let local;
        let stroke = if index as usize == state.board.strokes().count() {
            local = state.input.render_preview();
            local.as_ref()
        } else {
            state.board.strokes().nth(index as usize)
        };
        let Some(stroke) = stroke else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke {
            room: 1,
            stroke: stroke.clone(),
        })
        .encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

/// Validate a remote packet before its browser storage transaction.
#[no_mangle]
pub extern "C" fn validate_packet() -> i32 {
    STATE.with_borrow(|state| {
        if let Ok(Message::InkReplacement {
            room: 1,
            texts,
            hides,
        }) = Message::decode(&state.buffer)
        {
            return if state.board.validate_ink_replacement(&texts, &hides).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Text { room: 1, edit }) = Message::decode(&state.buffer) {
            return if state.board.validate_text(&edit).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Page { room: 1, edit }) = Message::decode(&state.buffer) {
            return if state.board.validate_page(&edit).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::PageStroke {
            room: 1,
            page,
            stroke,
        }) = Message::decode(&state.buffer)
        {
            return if state.board.validate_page_stroke(page, &stroke).is_ok() {
                0
            } else {
                -1
            };
        }
        if let Ok(Message::Edit { room: 1, edit }) = Message::decode(&state.buffer) {
            return if state.board.validate_edit(edit).is_ok() {
                0
            } else {
                -1
            };
        }
        let Ok(Message::Stroke { room: 1, stroke }) = Message::decode(&state.buffer) else {
            return -1;
        };
        if state
            .board
            .validate_page_stroke(FIRST_PAGE, &stroke)
            .is_ok()
        {
            0
        } else {
            -1
        }
    })
}

/// Produce the next bounded preview packet from canonical world coordinates.
/// Delivery is optional; the durable commit remains independent.
#[no_mangle]
pub extern "C" fn next_preview_packet() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(stroke) = state.input.preview() else {
            return 0;
        };
        let count = stroke.points.len();
        if state.input.is_shape() && state.sent_points > 0 {
            return 0;
        }
        if state.sent_points >= count {
            return 0;
        }
        let end;
        let message = if state.sent_points == 0 {
            end = 1;
            let mut first = stroke.clone();
            first.points.truncate(1);
            if state.page > FIRST_PAGE {
                Message::PageBegin {
                    room: 1,
                    page: state.page,
                    stroke: first,
                }
            } else {
                Message::Begin {
                    room: 1,
                    stroke: first,
                }
            }
        } else {
            end = (state.sent_points + 128).min(count);
            Message::Update {
                room: 1,
                stroke_id: stroke.id,
                sequence: state.sequence + 1,
                points: stroke.points[state.sent_points..end].to_vec(),
            }
        };
        let Ok(packet) = message.encode() else {
            return -1;
        };
        if state.sent_points != 0 {
            state.sequence += 1;
        }
        state.sent_points = end;
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn cancel_preview_packet() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(stroke) = state.input.preview() else {
            return 0;
        };
        let Ok(packet) = (Message::Cancel {
            room: 1,
            stroke_id: stroke.id,
        })
        .encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

/// The host has authenticated and authorized the publisher. The browser
/// still validates all geometry using the same core preview lifecycle.
#[no_mangle]
pub extern "C" fn receive_preview() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Ok(message) = Message::decode(&state.buffer) else {
            return -1;
        };
        let result = match message {
            Message::PageBegin {
                room: 1,
                page,
                stroke,
            } => {
                if state.board.stroke(stroke.id).is_some() {
                    return 0;
                }
                state.remote.begin_page(1, page, stroke)
            }
            Message::Begin { room: 1, stroke } => {
                if state.board.stroke(stroke.id).is_some() {
                    return 0;
                }
                state.remote.begin(1, stroke)
            }
            Message::Update {
                room: 1,
                stroke_id,
                sequence,
                points,
            } => {
                if state.board.stroke(stroke_id).is_some() {
                    return 0;
                }
                if state.remote.points().saturating_add(points.len()) > 100_000 {
                    return -1;
                }
                state.remote.update(1, stroke_id, sequence, &points)
            }
            Message::Cancel { room: 1, stroke_id } => {
                state.remote.finish_id(stroke_id);
                Ok(())
            }
            _ => return -1,
        };
        if result.is_ok() {
            0
        } else {
            -1
        }
    })
}

#[no_mangle]
pub extern "C" fn clear_remote_previews() {
    STATE.with_borrow_mut(|state| state.remote = Previews::default());
}

#[no_mangle]
pub extern "C" fn remote_preview_count() -> u32 {
    STATE.with_borrow(|state| {
        state
            .remote
            .page_strokes(state.page.max(FIRST_PAGE))
            .count() as u32
    })
}

#[no_mangle]
pub extern "C" fn render_remote_preview(index: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(stroke) = state
            .remote
            .page_strokes(state.page.max(FIRST_PAGE))
            .nth(index as usize)
        else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke {
            room: 1,
            stroke: stroke.clone(),
        })
        .encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

/// Settings are validated in the shared core and frozen at pointer-down.
#[no_mangle]
pub extern "C" fn configure_input(
    device: u32,
    tool: u32,
    offset_x: f64,
    offset_y: f64,
    sensitivity: f64,
) -> i32 {
    let (Ok(device), Ok(tool), Some(calibration)) = (
        Device::try_from(device),
        Tool::try_from(tool),
        Calibration::new(
            Point {
                x: offset_x,
                y: offset_y,
            },
            sensitivity,
        ),
    ) else {
        return -1;
    };
    STATE.with_borrow_mut(|state| {
        if state.input.preview().is_some() || state.staged.is_some() {
            return -1;
        }
        state.profile = InputProfile {
            device,
            tool,
            calibration,
        };
        0
    })
}

/// Select the nearest visible segment within a world-space radius.
#[no_mangle]
pub extern "C" fn select_object(x: f64, y: f64, radius: f64) -> i32 {
    STATE.with_borrow_mut(|state| {
        if !x.is_finite() || !y.is_finite() || !(0.1..=1000.).contains(&radius) {
            return -1;
        }
        let Some((id, _)) = state.board.nearest_segment(x, y, radius) else {
            return 0;
        };
        state.buffer = id.to_le_bytes().to_vec();
        16
    })
}
#[no_mangle]
pub extern "C" fn prepare_edit(
    id_hi: u64,
    id_lo: u64,
    target_hi: u64,
    target_lo: u64,
    visible: u32,
    dx: f64,
    dy: f64,
) -> i32 {
    let target = (u128::from(target_hi) << 64) | u128::from(target_lo);
    let (scale, rotation, layer) = STATE.with_borrow(|state| {
        state
            .board
            .winner(target)
            .map_or((1., 0., 0), |e| (e.scale, e.rotation, e.layer))
    });
    prepare_transform(
        id_hi, id_lo, target_hi, target_lo, visible, dx, dy, scale, rotation, layer,
    )
}

#[no_mangle]
pub extern "C" fn prepare_transform(
    id_hi: u64,
    id_lo: u64,
    target_hi: u64,
    target_lo: u64,
    visible: u32,
    dx: f64,
    dy: f64,
    scale: f64,
    rotation: f64,
    layer: i32,
) -> i32 {
    prepare_masked_edit(
        id_hi,
        id_lo,
        target_hi,
        target_lo,
        visible,
        dx,
        dy,
        scale,
        rotation,
        layer,
        uib_board::edit::PROPERTIES as u32,
        0,
    )
}

#[no_mangle]
pub extern "C" fn prepare_masked_edit(
    id_hi: u64,
    id_lo: u64,
    target_hi: u64,
    target_lo: u64,
    visible: u32,
    dx: f64,
    dy: f64,
    scale: f64,
    rotation: f64,
    layer: i32,
    mask: u32,
    segment: u32,
) -> i32 {
    prepare_edit_inner(
        id_hi, id_lo, target_hi, target_lo, visible, dx, dy, scale, rotation, layer, mask, segment,
        None,
    )
}

#[no_mangle]
pub extern "C" fn prepare_guarded_history(
    id_hi: u64,
    id_lo: u64,
    target_hi: u64,
    target_lo: u64,
    visible: u32,
    dx: f64,
    dy: f64,
    scale: f64,
    rotation: f64,
    layer: i32,
    mask: u32,
    segment: u32,
    source_hi: u64,
    source_lo: u64,
) -> i32 {
    prepare_edit_inner(
        id_hi,
        id_lo,
        target_hi,
        target_lo,
        visible,
        dx,
        dy,
        scale,
        rotation,
        layer,
        mask,
        segment,
        Some((u128::from(source_hi) << 64) | u128::from(source_lo)),
    )
}

#[allow(clippy::too_many_arguments)]
fn prepare_edit_inner(
    id_hi: u64,
    id_lo: u64,
    target_hi: u64,
    target_lo: u64,
    visible: u32,
    dx: f64,
    dy: f64,
    scale: f64,
    rotation: f64,
    layer: i32,
    mask: u32,
    segment: u32,
    source: Option<u128>,
) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
            || visible > 1
            || mask > 255
        {
            return -1;
        }
        let target = (u128::from(target_hi) << 64) | u128::from(target_lo);
        if !state.board.on_active_page(target) {
            return -1;
        }
        let Some(base) = state.board.stroke(target) else {
            return -1;
        };
        if mask == u32::from(uib_board::edit::SEGMENT)
            && segment as usize >= base.points.len().saturating_sub(1).max(1)
        {
            return -1;
        }
        let clock = state.board.max_edit_clock();
        let Some(clock) = clock.checked_add(1) else {
            return -1;
        };
        let edit = uib_board::edit::Edit {
            id: (u128::from(id_hi) << 64) | u128::from(id_lo),
            target,
            clock,
            visible: visible == 1,
            translation: Point { x: dx, y: dy },
            scale,
            rotation,
            layer,
            mask: mask as u8,
            segment,
            author: state.author,
            parent: 0,
        };
        let edit = if let Some(source) = source {
            let Ok(guarded) = state.board.guard_history_edit(source, edit) else {
                return -1;
            };
            guarded
        } else {
            if state.board.validate_edit(edit).is_err() {
                return -1;
            }
            edit
        };
        let Ok(packet) = (Message::Edit { room: 1, edit }).encode() else {
            return -1;
        };
        state.staged_edit = Some(edit);
        state.buffer = packet;
        state.buffer.len() as i32
    })
}
#[no_mangle]
pub extern "C" fn confirm_edit() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(edit) = state.staged_edit.take() else {
            return -1;
        };
        if state.board.apply_edit(edit).is_ok() {
            0
        } else {
            -1
        }
    })
}
#[no_mangle]
pub extern "C" fn abort_edit() {
    STATE.with_borrow_mut(|state| state.staged_edit = None);
}
#[no_mangle]
pub extern "C" fn object_state(hi: u64, lo: u64) -> i32 {
    STATE.with_borrow_mut(|state| {
        let id = (u128::from(hi) << 64) | u128::from(lo);
        if state.board.stroke(id).is_none() {
            return 0;
        }
        let (visible, dx, dy) = state.board.winner(id).map_or((true, 0., 0.), |e| {
            (e.visible, e.translation.x, e.translation.y)
        });
        state.buffer = vec![u8::from(visible)];
        state.buffer.extend_from_slice(&dx.to_le_bytes());
        state.buffer.extend_from_slice(&dy.to_le_bytes());
        let (scale, rotation, layer) = state
            .board
            .winner(id)
            .map_or((1., 0., 0), |e| (e.scale, e.rotation, e.layer));
        state.buffer.extend_from_slice(&scale.to_le_bytes());
        state.buffer.extend_from_slice(&rotation.to_le_bytes());
        state.buffer.extend_from_slice(&layer.to_le_bytes());
        37
    })
}

#[no_mangle]
pub extern "C" fn render_object(hi: u64, lo: u64, dx: f64, dy: f64) -> i32 {
    render_fragment(hi, lo, dx, dy, 0)
}

#[no_mangle]
pub extern "C" fn render_fragment(hi: u64, lo: u64, dx: f64, dy: f64, index: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        if !dx.is_finite() || !dy.is_finite() {
            return -1;
        }
        let id = (u128::from(hi) << 64) | u128::from(lo);
        let Some(stroke) = state
            .board
            .fragments(id, Point { x: dx, y: dy })
            .into_iter()
            .nth(index as usize)
        else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke { room: 1, stroke }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}
#[no_mangle]
pub extern "C" fn select_segment(x: f64, y: f64, radius: f64) -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some((id, index)) = state.board.nearest_segment(x, y, radius) else {
            return 0;
        };
        state.buffer = id.to_le_bytes().to_vec();
        state.buffer.extend_from_slice(&index.to_le_bytes());
        20
    })
}
#[no_mangle]
pub extern "C" fn segment_visible(hi: u64, lo: u64, index: u32) -> i32 {
    STATE.with_borrow(|state| {
        i32::from(
            state
                .board
                .segment_visible((u128::from(hi) << 64) | u128::from(lo), index),
        )
    })
}

#[no_mangle]
pub extern "C" fn set_history_author(hi: u64, lo: u64) -> i32 {
    STATE.with_borrow_mut(|state| {
        let id = (u128::from(hi) << 64) | u128::from(lo);
        if id == 0
            || state.staged.is_some()
            || state.staged_edit.is_some()
            || state.input.preview().is_some()
        {
            return -1;
        }
        state.author = id;
        0
    })
}
#[no_mangle]
pub extern "C" fn prepare_history(id_hi: u64, id_lo: u64, redo: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || state.input.preview().is_some()
            || redo > 1
        {
            return -1;
        }
        let Some(source) = state.board.history_tip(state.author, redo == 1) else {
            return 0;
        };
        let Ok(edit) = state.board.compensation(
            state.author,
            source,
            (u128::from(id_hi) << 64) | u128::from(id_lo),
        ) else {
            return -1;
        };
        let Ok(packet) = (Message::Edit { room: 1, edit }).encode() else {
            return -1;
        };
        state.staged_edit = Some(edit);
        state.buffer = packet;
        state.buffer.len() as i32
    })
}
#[no_mangle]
pub extern "C" fn history_available(redo: u32) -> i32 {
    STATE.with_borrow(|state| i32::from(state.board.history_tip(state.author, redo == 1).is_some()))
}

#[no_mangle]
pub extern "C" fn owned_fields(
    target_hi: u64,
    target_lo: u64,
    op_hi: u64,
    op_lo: u64,
    mask: u32,
    segment: u32,
) -> u32 {
    if mask > 255 {
        return 0;
    }
    STATE.with_borrow(|state| {
        u32::from(state.board.owned_fields(
            (u128::from(target_hi) << 64) | u128::from(target_lo),
            (u128::from(op_hi) << 64) | u128::from(op_lo),
            mask as u8,
            segment,
        ))
    })
}

/// Read the packed path from the ABI buffer. Keep hits in canonical state until commit.
#[no_mangle]
pub extern "C" fn sweep_eraser(radius: f64) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let (pairs, rest) = state.buffer.as_chunks::<16>();
        if !rest.is_empty() || pairs.len() > uib_board::eraser::MAX_ERASER_SAMPLES {
            return -1;
        }
        let points: Vec<_> = pairs
            .iter()
            .map(|p| Point {
                x: f64::from_le_bytes(p[..8].try_into().unwrap()),
                y: f64::from_le_bytes(p[8..].try_into().unwrap()),
            })
            .collect();
        let Ok(hits) = state.board.sweep_segments(&points, radius) else {
            return -1;
        };
        let merged: std::collections::BTreeSet<_> =
            state.eraser_hits.iter().copied().chain(hits).collect();
        if merged.len() > uib_board::eraser::MAX_ERASER_HITS {
            return -1;
        }
        if merged.len() != state.eraser_hits.len() {
            state.eraser_hits = merged.into_iter().collect();
            state.eraser_projection = Some(state.board.eraser_projection(&state.eraser_hits));
        }
        state.buffer.clear();
        for (id, index) in &state.eraser_hits {
            state.buffer.extend_from_slice(&id.to_le_bytes());
            state.buffer.extend_from_slice(&index.to_le_bytes());
        }
        state.buffer.len() as i32
    })
}
#[no_mangle]
pub extern "C" fn clear_target_count() -> u32 {
    STATE.with_borrow(|state| state.board.visible_page_objects().len() as u32)
}

#[no_mangle]
pub extern "C" fn prepare_clear() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let (ids, rest) = state.buffer.as_chunks::<16>();
        if !rest.is_empty() {
            return -1;
        }
        let ids: Vec<_> = ids.iter().map(|id| u128::from_le_bytes(*id)).collect();
        let Ok(edits) = state.board.prepare_clear(&ids, state.author) else {
            return -1;
        };
        state.buffer.clear();
        for edit in &edits {
            let Ok(packet) = (Message::Edit {
                room: 1,
                edit: *edit,
            })
            .encode() else {
                return -1;
            };
            state
                .buffer
                .extend_from_slice(&(packet.len() as u32).to_le_bytes());
            state.buffer.extend_from_slice(&packet);
        }
        state.staged_eraser = edits;
        state.eraser_projection = Some(Vec::new());
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn prepare_eraser() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let (ids, rest) = state.buffer.as_chunks::<16>();
        if !rest.is_empty() {
            return -1;
        }
        let ids: Vec<_> = ids.iter().map(|id| u128::from_le_bytes(*id)).collect();
        let Ok(edits) = state
            .board
            .prepare_segment_batch(&state.eraser_hits, &ids, state.author)
        else {
            return -1;
        };
        state.buffer.clear();
        for edit in &edits {
            let Ok(packet) = (Message::Edit {
                room: 1,
                edit: *edit,
            })
            .encode() else {
                return -1;
            };
            state
                .buffer
                .extend_from_slice(&(packet.len() as u32).to_le_bytes());
            state.buffer.extend_from_slice(&packet);
        }
        state.staged_eraser = edits;
        state.buffer.len() as i32
    })
}
#[no_mangle]
pub extern "C" fn confirm_eraser() -> i32 {
    STATE.with_borrow_mut(|state| {
        let edits = std::mem::take(&mut state.staged_eraser);
        if edits.is_empty() {
            return -1;
        }
        let result = if edits[0].mask == uib_board::edit::VISIBILITY {
            state.board.apply_clear_batch(&edits)
        } else {
            state.board.apply_segment_batch(&edits)
        };
        if result.is_err() {
            return -1;
        }
        state.eraser_hits.clear();
        state.eraser_projection = None;
        0
    })
}
#[no_mangle]
pub extern "C" fn cancel_eraser() {
    STATE.with_borrow_mut(|state| {
        state.eraser_hits.clear();
        state.eraser_projection = None;
        state.staged_eraser.clear();
    });
}

// Display-only ABI. Existing count/render remain the durable snapshot.
/// Build one sequential display snapshot; never re-scan the board for every item.
/// The snapshot is discarded as soon as the renderer completes its pass.
#[no_mangle]
pub extern "C" fn begin_display() -> u32 {
    STATE.with_borrow_mut(|state| {
        state.display_snapshot = match &state.eraser_projection {
            Some(strokes) => strokes.clone(),
            None => state.board.strokes().cloned().collect(),
        };
        state.display_snapshot.len() as u32
    })
}

#[no_mangle]
pub extern "C" fn display_packet(index: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(stroke) = state.display_snapshot.get(index as usize) else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke {
            room: 1,
            stroke: stroke.clone(),
        })
        .encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn end_display() {
    STATE.with_borrow_mut(|state| state.display_snapshot.clear());
}

#[no_mangle]
pub extern "C" fn render_local_preview() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(stroke) = state.input.render_preview() else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke { room: 1, stroke }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn display_count() -> u32 {
    STATE.with_borrow(|s| {
        s.eraser_projection
            .as_ref()
            .map_or_else(|| s.board.strokes().count(), Vec::len) as u32
    })
}
#[no_mangle]
pub extern "C" fn render_display(index: u32) -> i32 {
    STATE.with_borrow_mut(|s| {
        let stroke = match &s.eraser_projection {
            Some(p) => p.get(index as usize),
            None => s.board.strokes().nth(index as usize),
        };
        let Some(stroke) = stroke else {
            return 0;
        };
        let Ok(packet) = (Message::Stroke {
            room: 1,
            stroke: stroke.clone(),
        })
        .encode() else {
            return -1;
        };
        s.buffer = packet;
        s.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn select_page(hi: u64, lo: u64) -> i32 {
    STATE.with_borrow_mut(|state| {
        let page = (u128::from(hi) << 64) | u128::from(lo);
        if state.input.preview().is_some()
            || state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || !state.eraser_hits.is_empty()
        {
            return -1;
        }
        if !state
            .board
            .pages()
            .visible()
            .iter()
            .any(|entry| entry.page == page)
        {
            return -1;
        }
        state.page = page;
        state.board.set_active_page(Some(page));
        0
    })
}

#[no_mangle]
pub extern "C" fn list_pages() -> i32 {
    STATE.with_borrow_mut(|state| {
        let mut bytes = Vec::new();
        for page in state.board.pages().visible() {
            bytes.extend_from_slice(&page.page.to_le_bytes());
            bytes.extend_from_slice(&page.order.to_le_bytes());
            bytes.push(page.name.len() as u8);
            bytes.extend_from_slice(page.name.as_bytes());
        }
        state.buffer = bytes;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn prepare_page(
    id_hi: u64,
    id_lo: u64,
    page_hi: u64,
    page_lo: u64,
    order: i32,
    visible: u32,
) -> i32 {
    STATE.with_borrow_mut(|state| {
        if visible > 1 {
            return -1;
        }
        let Ok(name) = std::str::from_utf8(&state.buffer) else {
            return -1;
        };
        let Some(clock) = state.board.pages().clock().checked_add(1) else {
            return -1;
        };
        let edit = PageEdit {
            id: (u128::from(id_hi) << 64) | u128::from(id_lo),
            page: (u128::from(page_hi) << 64) | u128::from(page_lo),
            clock,
            visible: visible == 1,
            order,
            name: name.into(),
        };
        if state.board.validate_page(&edit).is_err() {
            return -1;
        }
        let Ok(packet) = (Message::Page { room: 1, edit }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn text_capacity() -> u32 {
    STATE.with_borrow(|state| state.board.remaining_text_capacity() as u32)
}

#[no_mangle]
pub extern "C" fn text_count() -> u32 {
    STATE.with_borrow(|state| state.board.visible_text().count() as u32)
}

#[no_mangle]
pub extern "C" fn text_packet(index: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        let Some(edit) = state.board.visible_text().nth(index as usize).cloned() else {
            return 0;
        };
        let Ok(packet) = (Message::Text { room: 1, edit }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn text_winner(hi: u64, lo: u64) -> i32 {
    STATE.with_borrow_mut(|state| {
        let object = (u128::from(hi) << 64) | u128::from(lo);
        let Some(edit) = state.board.text_winner(object).cloned() else {
            return 0;
        };
        let Ok(packet) = (Message::Text { room: 1, edit }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn prepare_text() -> i32 {
    STATE.with_borrow_mut(|state| {
        let Ok(Message::Text { room: 1, mut edit }) = Message::decode(&state.buffer) else {
            return -1;
        };
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
            || edit.page != state.page.max(FIRST_PAGE)
        {
            return -1;
        }
        let Some(clock) = state.board.max_edit_clock().checked_add(1) else {
            return -1;
        };
        edit.clock = clock;
        if state.board.validate_text(&edit).is_err() {
            return -1;
        }
        let Ok(packet) = (Message::Text { room: 1, edit }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn recognize_digit(alphabet: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        // Input: count, then point counts and f64 coordinate pairs.
        let mut data = state.buffer.as_slice();
        let take_u32 = |data: &mut &[u8]| -> Option<usize> {
            let (head, tail) = data.split_at_checked(4)?;
            *data = tail;
            Some(u32::from_le_bytes(head.try_into().ok()?) as usize)
        };
        let Some(count) = take_u32(&mut data) else {
            return -1;
        };
        if !(1..=128).contains(&count) {
            return -1;
        }
        let mut strokes = Vec::new();
        let mut total = 0;
        for _ in 0..count {
            let Some(n) = take_u32(&mut data) else {
                return -1;
            };
            if n == 0 || n > 8192 - total {
                return -1;
            }
            total += n;
            if total > 8192 {
                return -1;
            }
            let Some((bytes, tail)) = data.split_at_checked(n * 16) else {
                return -1;
            };
            data = tail;
            strokes.push(
                bytes
                    .as_chunks::<16>()
                    .0
                    .iter()
                    .map(|p| Point {
                        x: f64::from_le_bytes(p[..8].try_into().unwrap()),
                        y: f64::from_le_bytes(p[8..].try_into().unwrap()),
                    })
                    .collect(),
            );
        }
        if !data.is_empty() {
            return -1;
        }
        if matches!(alphabet, 100 | 102) {
            let segment = if alphabet == 102 {
                uib_board::handwriting::segment_words
            } else {
                uib_board::handwriting::segment
            };
            let Some(lines) = segment(&strokes) else {
                return -1;
            };
            state.buffer = lines
                .iter()
                .map(|line| {
                    line.iter()
                        .map(|group| {
                            group
                                .iter()
                                .map(usize::to_string)
                                .collect::<Vec<_>>()
                                .join(",")
                        })
                        .collect::<Vec<_>>()
                        .join(";")
                })
                .collect::<Vec<_>>()
                .join("\n")
                .into_bytes();
            return state.buffer.len() as i32;
        }
        if alphabet == 101 {
            let Some(descriptor) = uib_board::handwriting::descriptor(&strokes) else {
                return 0;
            };
            state.buffer = descriptor.to_vec();
            return 32;
        }
        if (200..=203).contains(&alphabet) {
            let result = uib_board::handwriting::sequence::recognize_word(&strokes, alphabet - 200);
            state.buffer = result
                .iter()
                .map(|c| format!("{}\t{}", c.score, c.label))
                .collect::<Vec<_>>()
                .join("\n")
                .into_bytes();
            return state.buffer.len() as i32;
        }
        if (300..=303).contains(&alphabet) {
            let result = uib_board::handwriting::recognize_glyph(&strokes, alphabet - 300);
            state.buffer = result
                .iter()
                .map(|c| format!("{}\t{}", c.score, c.label))
                .collect::<Vec<_>>()
                .join("\n")
                .into_bytes();
            return state.buffer.len() as i32;
        }
        let result = uib_board::handwriting::recognize_glyph(&strokes, alphabet);
        state.buffer = result
            .iter()
            .map(|c| c.label.as_str())
            .collect::<Vec<_>>()
            .join(",")
            .into_bytes();
        state.buffer.len() as i32
    })
}

/// Pack prepared text and staged visibility edits using the canonical codec.
#[no_mangle]
pub extern "C" fn prepare_ink_replacement() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let mut texts = Vec::new();
        let mut hides = state.staged_eraser.clone();
        let mut rest = state.buffer.as_slice();
        while !rest.is_empty() {
            let Some((size, tail)) = rest.split_at_checked(4) else {
                return -1;
            };
            let size = u32::from_le_bytes(size.try_into().unwrap()) as usize;
            let Some((packet, tail)) = tail.split_at_checked(size) else {
                return -1;
            };
            match Message::decode(packet) {
                Ok(Message::Text { room: 1, edit }) => texts.push(edit),
                Ok(Message::Edit { room: 1, edit }) if state.staged_eraser.is_empty() => {
                    hides.push(edit);
                }
                _ => return -1,
            }
            if texts.len() > 128 || hides.len() > 512 {
                return -1;
            }
            rest = tail;
        }
        if state
            .board
            .validate_ink_replacement(&texts, &hides)
            != Ok(uib_board::Outcome::Applied)
        {
            return -1;
        }
        let Ok(packet) = (Message::InkReplacement {
            room: 1,
            texts,
            hides,
        })
        .encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

/// Prepare a visibility compensation for an envelope without staging a mutation.
#[no_mangle]
pub extern "C" fn prepare_replacement_visibility() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let Ok(bytes) = <&[u8; 64]>::try_from(state.buffer.as_slice()) else {
            return -1;
        };
        let target = u128::from_le_bytes(bytes[..16].try_into().unwrap());
        let source = u128::from_le_bytes(bytes[16..32].try_into().unwrap());
        let id = u128::from_le_bytes(bytes[32..48].try_into().unwrap());
        let author = u128::from_le_bytes(bytes[48..64].try_into().unwrap());
        if !state.board.on_active_page(target)
            || state.board.owned_fields(target, source, uib_board::edit::VISIBILITY, 0)
                != uib_board::edit::VISIBILITY
        {
            return -1;
        }
        let Some(old) = state.board.edit(source) else {
            return -1;
        };
        let Some(clock) = state.board.max_edit_clock().checked_add(1) else {
            return -1;
        };
        let mut edit = *old;
        edit.id = id;
        edit.clock = clock;
        edit.visible = !old.visible;
        edit.author = author;
        edit.parent = source;
        if state.board.validate_edit(edit) != Ok(uib_board::Outcome::Applied) {
            return -1;
        }
        let Ok(packet) = (Message::Edit { room: 1, edit }).encode() else {
            return -1;
        };
        state.buffer = packet;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn prepare_hide() -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.staged.is_some()
            || state.staged_edit.is_some()
            || !state.staged_eraser.is_empty()
            || state.input.preview().is_some()
        {
            return -1;
        }
        let (pairs, rest) = state.buffer.as_chunks::<32>();
        if !rest.is_empty() || pairs.is_empty() || pairs.len() > 512 {
            return -1;
        }
        let targets: Vec<_> = pairs
            .iter()
            .map(|pair| u128::from_le_bytes(pair[..16].try_into().unwrap()))
            .collect();
        let ids: Vec<_> = pairs
            .iter()
            .map(|pair| u128::from_le_bytes(pair[16..].try_into().unwrap()))
            .collect();
        let Ok(edits) = state.board.prepare_hide(&targets, &ids, state.author) else {
            return -1;
        };
        state.buffer.clear();
        for edit in &edits {
            let Ok(packet) = (Message::Edit {
                room: 1,
                edit: *edit,
            })
            .encode() else {
                return -1;
            };
            state
                .buffer
                .extend_from_slice(&(packet.len() as u32).to_le_bytes());
            state.buffer.extend_from_slice(&packet);
        }
        state.staged_eraser = edits;
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn handwriting_distance() -> f64 {
    STATE.with_borrow(|state| {
        if state.buffer.len() != 64 {
            return f64::INFINITY;
        }
        let a = state.buffer[..32].try_into().unwrap();
        let b = state.buffer[32..].try_into().unwrap();
        uib_board::handwriting::descriptor_distance(a, b)
    })
}

#[no_mangle]
pub extern "C" fn handwriting_context(alphabet: u32) -> i32 {
    STATE.with_borrow_mut(|state| {
        if state.buffer.len() > 32768 || alphabet > 3 {
            return -1;
        }
        let Ok(input) = std::str::from_utf8(&state.buffer) else {
            return -1;
        };
        let mut tokens = Vec::new();
        for row in input.split('\n') {
            let mut candidates = Vec::new();
            for entry in row.split(';').filter(|s| !s.is_empty()) {
                let Some((score, label)) = entry.split_once('\t') else {
                    return -1;
                };
                let Ok(score) = score.parse::<f64>() else {
                    return -1;
                };
                if !score.is_finite() || label.is_empty() || label.len() > 64 {
                    return -1;
                }
                candidates.push(uib_board::handwriting::Candidate {
                    label: label.into(),
                    score,
                });
            }
            if candidates.len() > 3 {
                return -1;
            }
            tokens.push(candidates);
        }
        if tokens.len() > 128 {
            return -1;
        }
        state.buffer = uib_board::handwriting::sequence::contextualize(&tokens, alphabet)
            .join("\n")
            .into_bytes();
        state.buffer.len() as i32
    })
}

#[no_mangle]
pub extern "C" fn handwriting_delay(gap: u32, previous: u32, letters: u32) -> u32 {
    uib_board::handwriting::completion_delay(gap, previous, letters != 0)
}
