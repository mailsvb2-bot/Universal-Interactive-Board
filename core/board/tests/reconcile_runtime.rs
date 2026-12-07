use std::fs;
use uib_board::journal::JournaledBoard;
use uib_board::protocol::Message;
use uib_board::resource::{Profile, Thermal};
use uib_board::runtime::RoomRuntime;
use uib_board::session::Role;
use uib_board::{Point, Stroke};

#[test]
fn replay_survives_restart_and_thermal_limits_without_losing_durable_strokes() {
    let dir = std::env::temp_dir().join(format!("uib-replay-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let source_path = dir.join("source");
    let target_path = dir.join("target");
    let mut source = JournaledBoard::open(&source_path).unwrap();
    for id in 1..=5 {
        source
            .commit(Stroke {
                id,
                points: vec![Point { x: 1.0, y: 2.0 }],
                rgba: [0, 0, 0, 255],
                width: 2.0,
            })
            .unwrap();
    }
    let mut a = RoomRuntime::new(1, source).unwrap();
    let mut b = RoomRuntime::new(1, JournaledBoard::open(&target_path).unwrap()).unwrap();
    let viewer = a.approve(2, Role::Viewer, 1, 100).unwrap();
    let editor = b.approve(1, Role::Editor, 1, 100).unwrap();
    a.configure_resources(Profile::Balanced, Thermal::Critical);
    let packets = a.replay_next(viewer, 2).unwrap();
    assert_eq!(packets.len(), 1);
    let ack = b.receive(editor, &packets[0], 2).unwrap().unwrap();
    assert_eq!(a.retry_pending(viewer, 3).unwrap(), packets);
    a.receive(viewer, &ack, 3).unwrap();
    a.receive(viewer, &ack, 3).unwrap();
    assert_eq!(a.peer_progress(viewer, 3).unwrap().confirmed, 1);
    drop(a);
    drop(b);
    let mut a = RoomRuntime::new(1, JournaledBoard::open(&source_path).unwrap()).unwrap();
    let mut b = RoomRuntime::new(1, JournaledBoard::open(&target_path).unwrap()).unwrap();
    let viewer = a.approve(2, Role::Viewer, 1, 100).unwrap();
    let editor = b.approve(1, Role::Editor, 1, 100).unwrap();
    a.configure_resources(Profile::UltraLowPower, Thermal::Normal);
    let packets = a.replay_next(viewer, 2).unwrap();
    assert_eq!(packets.len(), 4);
    for packet in packets {
        let ack = b.receive(editor, &packet, 2).unwrap().unwrap();
        a.receive(viewer, &ack, 2).unwrap();
    }
    let packets = a.replay_next(viewer, 3).unwrap();
    assert_eq!(packets.len(), 1);
    for packet in packets {
        let ack = b.receive(editor, &packet, 3).unwrap().unwrap();
        a.receive(viewer, &ack, 3).unwrap();
    }
    assert!(a.replay_next(viewer, 4).unwrap().is_empty());
    assert_eq!(a.peer_progress(viewer, 4).unwrap().confirmed, 5);
    assert_eq!(b.diagnostics().durable_strokes, 5);
    let preview = Message::Begin {
        room: 1,
        stroke: Stroke {
            id: 8,
            points: vec![Point { x: 2.0, y: 2.0 }],
            rgba: [0, 0, 0, 255],
            width: 2.0,
        },
    }
    .encode()
    .unwrap();
    b.receive(editor, &preview, 4).unwrap();
    assert_eq!(b.diagnostics().preview_points, 1);
    b.configure_resources(Profile::Balanced, Thermal::Critical);
    assert_eq!(b.diagnostics().preview_points, 0);
    assert_eq!(b.diagnostics().durable_strokes, 5);
    drop(a);
    drop(b);
    fs::remove_dir_all(dir).unwrap();
}
