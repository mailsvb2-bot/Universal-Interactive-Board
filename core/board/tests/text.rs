use uib_board::{protocol::Message, text::TextEdit, Board, Outcome, Point};

#[test]
fn unicode_text_roundtrip_and_convergence() {
    let a = TextEdit {
        ink: None,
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
        ink: Some(uib_board::text::InkStyle {
            rgba: [212, 0, 3, 255],
            width: 191.5,
            pen_width: None,
        }),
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
    let mut packet = message.encode().unwrap();
    assert_eq!(Message::decode(&packet).unwrap(), message);
    packet[8300..8308].copy_from_slice(&f64::NAN.to_le_bytes());
    assert!(Message::decode(&packet).is_err());
    packet[8295] = 2;
    assert!(Message::decode(&packet).is_err());
}

#[test]
fn pen_width_roundtrip_and_validation() {
    let edit = TextEdit {
        ink: Some(uib_board::text::InkStyle {
            rgba: [12, 34, 56, 255],
            width: 191.5,
            pen_width: Some(12.25),
        }),
        id: 11,
        object: 12,
        page: 1,
        clock: 1,
        visible: true,
        origin: Point { x: 100., y: 200. },
        size: 80.,
        text: "Мир".into(),
    };
    let message = Message::Text { room: 1, edit };
    let packet = message.encode().unwrap();
    assert_eq!(packet[8295], 2);
    assert_eq!(Message::decode(&packet).unwrap(), message);
    for invalid in [0., -1., 101., f64::NAN, f64::INFINITY] {
        let mut malformed = packet.clone();
        malformed[8308..8316].copy_from_slice(&invalid.to_le_bytes());
        assert!(Message::decode(&malformed).is_err());
    }
    let mut malformed = packet.clone();
    malformed[8316] = 1;
    assert!(Message::decode(&malformed).is_err());
}
