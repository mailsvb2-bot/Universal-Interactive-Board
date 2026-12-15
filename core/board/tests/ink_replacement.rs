use uib_board::{
    edit::{Edit, VISIBILITY},
    text::TextEdit,
    ApplyError, Board, Outcome, Point, Stroke,
};

fn fixture() -> (Board, TextEdit, Edit) {
    let mut board = Board::default();
    board
        .apply_stroke(Stroke {
            id: 10,
            points: vec![Point { x: 1., y: 2. }, Point { x: 3., y: 4. }],
            rgba: [0, 0, 0, 255],
            width: 3.,
        })
        .unwrap();
    let text = TextEdit {
        ink: None,
        id: 20,
        object: 21,
        page: 1,
        clock: 1,
        visible: true,
        origin: Point { x: 1., y: 2. },
        size: 24.,
        text: "Мир".into(),
    };
    let mut hide = Edit::identity(10);
    hide.id = 30;
    hide.clock = 2;
    hide.mask = VISIBILITY;
    hide.visible = false;
    (board, text, hide)
}

#[test]
fn replacement_is_atomic_and_retry_is_idempotent() {
    let (mut board, text, hide) = fixture();
    assert_eq!(
        board.apply_ink_replacement(std::slice::from_ref(&text), &[hide]),
        Ok(Outcome::Applied)
    );
    assert_eq!(board.strokes().count(), 0);
    assert_eq!(board.visible_text().next(), Some(&text));
    assert_eq!(
        board.apply_ink_replacement(&[text], &[hide]),
        Ok(Outcome::Duplicate)
    );
}

#[test]
fn cross_register_collision_leaves_original_ink() {
    let (mut board, text, mut hide) = fixture();
    hide.id = text.id;
    assert_eq!(
        board.apply_ink_replacement(&[text], &[hide]),
        Err(ApplyError::ConflictingId)
    );
    assert_eq!(board.strokes().count(), 1);
    assert_eq!(board.visible_text().count(), 0);
}

#[test]
fn invalid_last_source_does_not_apply_first_source() {
    let (mut board, text, hide) = fixture();
    let mut invalid = hide;
    invalid.id = 31;
    invalid.target = 999;
    assert_eq!(
        board.apply_ink_replacement(&[text], &[hide, invalid]),
        Err(ApplyError::InvalidStroke)
    );
    assert_eq!(board.strokes().count(), 1);
    assert_eq!(board.visible_text().count(), 0);
}

#[test]
fn partial_retry_is_not_reported_as_success() {
    let (mut board, text, hide) = fixture();
    board.apply_text(text.clone()).unwrap();
    assert_eq!(
        board.apply_ink_replacement(&[text], &[hide]),
        Err(ApplyError::ConflictingId)
    );
    assert_eq!(board.strokes().count(), 1);
}

#[test]
fn replacement_members_cannot_be_replayed_as_independent_operations() {
    let (mut board, text, hide) = fixture();
    board
        .apply_ink_replacement(std::slice::from_ref(&text), &[hide])
        .unwrap();
    assert_eq!(
        board.apply_text(text.clone()),
        Err(ApplyError::ConflictingId)
    );
    assert_eq!(board.apply_edit(hide), Err(ApplyError::ConflictingId));
    let mut changed = text.clone();
    changed.text = "other".into();
    assert_eq!(
        board.apply_ink_replacement(&[changed], &[hide]),
        Err(ApplyError::ConflictingId)
    );
    assert_eq!(
        board.apply_ink_replacement(&[text], &[hide]),
        Ok(Outcome::Duplicate)
    );
}
