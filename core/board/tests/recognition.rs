use uib_board::{recognition::recognize, Point};

#[test]
fn straight_ink_is_recognized_but_zigzag_is_not() {
    let line: Vec<_> = (0..20)
        .map(|i| Point {
            x: f64::from(i) * 5.,
            y: f64::from(i % 2),
        })
        .collect();
    assert_eq!(recognize(&line).unwrap(), vec![line[0], line[19]]);
    let zigzag: Vec<_> = (0..20)
        .map(|i| Point {
            x: f64::from(i) * 5.,
            y: f64::from(i % 2) * 20.,
        })
        .collect();
    assert!(recognize(&zigzag).is_none());
}

#[test]
fn closed_ellipse_is_recognized_but_open_arc_is_not() {
    let ellipse: Vec<_> = (0..=96)
        .map(|i| {
            let a = std::f64::consts::TAU * f64::from(i) / 96.;
            Point {
                x: 100. + 55. * a.cos(),
                y: 100. + 35. * a.sin(),
            }
        })
        .collect();
    assert_eq!(recognize(&ellipse).unwrap().len(), 97);
    assert!(recognize(&ellipse[..60]).is_none());
    let mut repeated = ellipse.clone();
    repeated.extend_from_slice(&ellipse);
    assert!(recognize(&repeated).is_none());
}
