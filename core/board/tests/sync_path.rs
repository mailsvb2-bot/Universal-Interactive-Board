use std::fs;
use uib_board::journal::JournaledBoard;
use uib_board::sync::{SyncError, SyncSession};
use uib_board::{Outcome, Point, Stroke};

#[test]
fn retry_and_ack_use_the_durable_document_owner() {
    let dir = std::env::temp_dir().join(format!("uib-sync-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let a_path = dir.join("a.bin");
    let b_path = dir.join("b.bin");
    let mut a = JournaledBoard::open(&a_path).unwrap();
    let mut b = JournaledBoard::open(&b_path).unwrap();
    let stroke = Stroke {
        id: 1,
        points: vec![Point { x: 2.0, y: 3.0 }],
        rgba: [0, 0, 0, 255],
        width: 2.0,
    };
    assert_eq!(a.commit(stroke.clone()).unwrap(), Outcome::Applied);
    let mut sender = SyncSession::new(1, false).unwrap();
    let mut receiver = SyncSession::new(1, true).unwrap();
    let packet = sender.send_stroke(&a, 1).unwrap();
    let mut viewer = SyncSession::new(1, false).unwrap();
    assert!(matches!(
        viewer.receive(&mut b, &packet),
        Err(SyncError::ReadOnly)
    ));
    let mut wrong_room = SyncSession::new(2, true).unwrap();
    assert!(matches!(
        wrong_room.receive(&mut b, &packet),
        Err(SyncError::WrongRoom)
    ));
    assert_eq!(b.board().strokes().count(), 0);
    receiver.receive(&mut b, &packet).unwrap();
    drop(b);
    let mut b = JournaledBoard::open(&b_path).unwrap();
    let retry = sender.send_stroke(&a, 1).unwrap();
    let ack = receiver.receive(&mut b, &retry).unwrap().unwrap();
    assert_eq!(b.board().strokes().count(), 1);
    assert_eq!(b.board().stroke(1), Some(&stroke));
    assert!(sender.receive(&mut a, &ack).unwrap().is_none());
    assert_eq!(sender.pending().count(), 0);
    drop(a);
    drop(b);
    fs::remove_dir_all(dir).unwrap();
}
