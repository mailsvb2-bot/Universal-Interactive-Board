use uib_board::coordinates::Viewport;
use uib_board::ink::InkProfile;
use uib_board::input::{InputEngine, InputError, Sample};
use uib_board::journal::JournaledBoard;
use uib_board::{Outcome, Point};

fn sample(pointer: u64, x: f64, y: f64, time_us: u64) -> Sample {
    Sample {
        pointer,
        screen: Point { x, y },
        time_us,
    }
}

#[test]
fn scaled_input_commits_through_document_owner() {
    let mut input = InputEngine::default();
    let path = std::env::temp_dir().join(format!("uib-input-{}.bin", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let mut board = JournaledBoard::open(&path).unwrap();
    let viewport =
        Viewport::new(Point { x: 10.0, y: 20.0 }, 5.0, Point { x: 0.0, y: 0.0 }).unwrap();
    input
        .begin(sample(1, 5.0, 10.0, 1), viewport, 1, [0, 0, 0, 255], 2.0)
        .unwrap();
    assert!(matches!(
        input.append(sample(2, 15.0, 10.0, 2)),
        Err(InputError::WrongPointer)
    ));
    input.append(sample(1, 15.0, 10.0, 2)).unwrap();
    assert_eq!(board.board().strokes().count(), 0);
    assert_eq!(
        input
            .finish(1, InkProfile::new(0.0).unwrap(), &mut board)
            .unwrap(),
        Outcome::Applied
    );
    assert_eq!(
        board.board().strokes().next().unwrap().points,
        vec![Point { x: 11.0, y: 22.0 }, Point { x: 13.0, y: 22.0 }]
    );
    assert!(input.preview().is_none());
    drop(board);
    let restored = JournaledBoard::open(&path).unwrap();
    assert_eq!(restored.board().strokes().count(), 1);
    drop(restored);
    std::fs::remove_file(path).unwrap();
}
