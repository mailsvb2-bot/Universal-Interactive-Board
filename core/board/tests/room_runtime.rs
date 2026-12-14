use std::fs;
use std::io::{Cursor, Read, Write};
use uib_board::journal::JournaledBoard;
use uib_board::protocol::Message;
use uib_board::runtime::{RoomRuntime, RuntimeError};
use uib_board::session::{Role, SessionError};
use uib_board::transport::{exchange, read_frame, write_frame};
use uib_board::{Point, Stroke};

struct Duplex {
    input: Cursor<Vec<u8>>,
    output: Vec<u8>,
}

impl Read for Duplex {
    fn read(&mut self, data: &mut [u8]) -> std::io::Result<usize> {
        self.input.read(data)
    }
}
impl Write for Duplex {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.output.write(data)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn stroke() -> Stroke {
    Stroke {
        id: 8,
        points: vec![Point { x: 2.0, y: 3.0 }],
        rgba: [0, 0, 0, 255],
        width: 2.0,
    }
}

#[test]
fn runtime_stream_preview_commit_revoke_and_expiry() {
    let dir = std::env::temp_dir().join(format!("uib-runtime-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("room.bin");
    let journal = JournaledBoard::open(&path).unwrap();
    let mut room = RoomRuntime::new(1, journal).unwrap();
    let editor = room.approve(7, Role::Editor, 1, 100).unwrap();
    let viewer = room.approve(9, Role::Viewer, 1, 100).unwrap();
    let begin = Message::Begin {
        room: 1,
        stroke: stroke(),
    }
    .encode()
    .unwrap();
    assert!(matches!(
        room.receive(viewer, &begin, 2),
        Err(RuntimeError::Session(SessionError::ReadOnly))
    ));
    room.receive(editor, &begin, 2).unwrap();
    let update = Message::Update {
        room: 1,
        stroke_id: 8,
        sequence: 1,
        points: vec![Point { x: 4.0, y: 5.0 }],
    };
    room.receive(editor, &update.encode().unwrap(), 3).unwrap();
    assert_eq!(room.previews().next().unwrap().points.len(), 2);
    assert_eq!(room.board().strokes().count(), 0);
    let mut final_stroke = stroke();
    final_stroke.points.push(Point { x: 4.0, y: 5.0 });
    let packet = Message::Stroke {
        room: 1,
        stroke: final_stroke,
    }
    .encode()
    .unwrap();
    let mut input = Vec::new();
    write_frame(&mut input, &packet).unwrap();
    let mut stream = Duplex {
        input: Cursor::new(input),
        output: Vec::new(),
    };
    assert!(exchange(&mut stream, &mut room, editor, 4).unwrap());
    assert_eq!(room.previews().count(), 0);
    assert_eq!(room.board().strokes().count(), 1);
    let ack = read_frame(&mut Cursor::new(stream.output))
        .unwrap()
        .unwrap();
    assert_eq!(
        Message::decode(&ack).unwrap(),
        Message::DurableAck {
            room: 1,
            stroke_id: 8
        }
    );
    room.revoke(7);
    assert!(matches!(
        room.receive(editor, &packet, 5),
        Err(RuntimeError::Session(SessionError::Revoked))
    ));
    let editor2 = room.approve(7, Role::Editor, 5, 2).unwrap();
    let mut next = stroke();
    next.id = 10;
    room.begin_preview(editor2, next, 6).unwrap();
    room.tick(7).unwrap();
    assert_eq!(room.previews().count(), 0);
    assert!(matches!(
        room.receive(editor2, &packet, 7),
        Err(RuntimeError::Session(SessionError::Expired))
    ));
    drop(room);
    assert_eq!(
        JournaledBoard::open(&path)
            .unwrap()
            .board()
            .strokes()
            .count(),
        1
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn unacknowledged_text_can_be_retried() {
    let path = std::env::temp_dir().join(format!("uib-text-retry-{}", std::process::id()));
    let journal = JournaledBoard::open(&path).unwrap();
    let mut room = RoomRuntime::new(1, journal).unwrap();
    let editor = room.approve(7, Role::Editor, 1, 100).unwrap();
    let viewer = room.approve(9, Role::Viewer, 1, 100).unwrap();
    let packet = Message::Text {
        room: 1,
        edit: uib_board::text::TextEdit {
            ink: None,
            id: 8,
            object: 10,
            page: 1,
            clock: 1,
            visible: true,
            origin: Point { x: 2., y: 3. },
            size: 24.,
            text: "Мир".into(),
        },
    }
    .encode()
    .unwrap();
    room.receive(editor, &packet, 2).unwrap();
    assert_eq!(room.replay_next(viewer, 3).unwrap(), vec![packet.clone()]);
    assert_eq!(room.retry_pending(viewer, 4).unwrap(), vec![packet]);
    let ack = Message::DurableAck {
        room: 1,
        stroke_id: 8,
    }
    .encode()
    .unwrap();
    room.receive(viewer, &ack, 5).unwrap();
    assert!(room.retry_pending(viewer, 6).unwrap().is_empty());
    assert!(room.peer_caught_up(viewer, 7).unwrap());
    drop(room);
    fs::remove_file(path).unwrap();
}
