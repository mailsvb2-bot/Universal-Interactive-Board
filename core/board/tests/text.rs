use uib_board::{protocol::Message, text::TextEdit, Board, Outcome, Point};

#[test]
fn unicode_text_roundtrip_and_convergence() {
    let a = TextEdit {
        id: 1,
        object: 10,
        page: 1,
        clock: 1,
        visible: true,
        origin: Point { x: 20., y: 30. },
        size: 24.,
        text: "Привет\n你好\nمرحبا".into(),
    };
    let packet = Message::Text {
        room: 1,
        edit: a.clone(),
    }
    .encode()
    .unwrap();
    assert_eq!(
        Message::decode(&packet).unwrap(),
        Message::Text {
            room: 1,
            edit: a.clone()
        }
    );
    let mut b = a.clone();
    b.id = 2;
    b.clock = 2;
    b.text = "новая строка".into();
    let mut left = Board::default();
    let mut right = Board::default();
    assert_eq!(left.apply_text(a.clone()).unwrap(), Outcome::Applied);
    left.apply_text(b.clone()).unwrap();
    right.apply_text(b.clone()).unwrap();
    right.apply_text(a.clone()).unwrap();
    assert_eq!(
        left.visible_text().collect::<Vec<_>>(),
        right.visible_text().collect::<Vec<_>>()
    );
    assert_eq!(left.visible_text().next(), Some(&b));
    assert_eq!(left.apply_text(a).unwrap(), Outcome::Duplicate);
}

#[test]
fn large_ink_text_preserves_size_in_wire_format() {
    let edit = TextEdit {
        id: 1,
        object: 2,
        page: 1,
        clock: 1,
        visible: true,
        origin: Point { x: 100., y: 200. },
        size: 420.,
        text: "5".into(),
    };
    let message = Message::Text { room: 1, edit };
    assert_eq!(Message::decode(&message.encode().unwrap()).unwrap(), message);
}
