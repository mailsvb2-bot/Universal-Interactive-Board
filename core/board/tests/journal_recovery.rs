use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use uib_board::journal::{JournalError, JournaledBoard};
use uib_board::{Outcome, Point, Stroke};

struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("uib-{name}-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn file(&self) -> PathBuf {
        self.0.join("board.bin")
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn stroke(id: u128) -> Stroke {
    Stroke {
        id,
        points: vec![Point { x: 1.0, y: 2.0 }],
        rgba: [0, 0, 0, 255],
        width: 1.0,
    }
}

#[test]
fn exclusive_owner_and_explicit_tail_recovery() {
    let dir = Temp::new("recover");
    let path = dir.file();
    let mut board = JournaledBoard::open(&path).unwrap();
    assert_eq!(board.commit(stroke(1)).unwrap(), Outcome::Applied);
    assert!(JournaledBoard::open(&path).is_err());
    drop(board);
    let valid_bytes = fs::metadata(&path).unwrap().len();
    let mut file = OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(&[1, 2, 3]).unwrap();
    file.sync_all().unwrap();
    drop(file);
    assert!(matches!(
        JournaledBoard::open(&path),
        Err(JournalError::IncompleteTail { .. })
    ));
    assert_eq!(fs::metadata(&path).unwrap().len(), valid_bytes + 3);
    let mut recovered = JournaledBoard::recover_incomplete_tail(&path).unwrap();
    assert_eq!(recovered.board().strokes().count(), 1);
    assert_eq!(fs::metadata(&path).unwrap().len(), valid_bytes);
    assert_eq!(recovered.commit(stroke(1)).unwrap(), Outcome::Duplicate);
    assert_eq!(recovered.commit(stroke(2)).unwrap(), Outcome::Applied);
    drop(recovered);
    assert_eq!(
        JournaledBoard::open(&path)
            .unwrap()
            .board()
            .strokes()
            .count(),
        2
    );
}

#[test]
fn corrupt_complete_frame_is_not_truncated() {
    let dir = Temp::new("corrupt");
    let path = dir.file();
    let mut board = JournaledBoard::open(&path).unwrap();
    board.commit(stroke(1)).unwrap();
    drop(board);
    let mut data = fs::read(&path).unwrap();
    *data.last_mut().unwrap() ^= 1;
    fs::write(&path, &data).unwrap();
    assert!(matches!(
        JournaledBoard::recover_incomplete_tail(&path),
        Err(JournalError::InvalidRecord)
    ));
    assert_eq!(fs::read(path).unwrap(), data);
}
