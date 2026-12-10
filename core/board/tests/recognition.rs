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

fn sample_polygon(corners: &[(f64, f64)]) -> Vec<Point> {
    let mut points = Vec::new();
    for edge in corners.windows(2) {
        for i in 0..12 {
            let t = f64::from(i) / 12.;
            points.push(Point {
                x: edge[0].0 + (edge[1].0 - edge[0].0) * t,
                y: edge[0].1 + (edge[1].1 - edge[0].1) * t,
            });
        }
    }
    let &(x, y) = corners.last().unwrap();
    points.push(Point { x, y });
    points
}

#[test]
fn convex_polygons_are_recognized_but_concave_ink_is_not() {
    let triangle = sample_polygon(&[(0., 0.), (100., 0.), (50., 90.), (0., 0.)]);
    assert_eq!(recognize(&triangle).unwrap().len(), 4);
    let rectangle = sample_polygon(&[(0., 0.), (100., 0.), (100., 70.), (0., 70.), (0., 0.)]);
    assert_eq!(recognize(&rectangle).unwrap().len(), 5);
    let concave = sample_polygon(&[(0., 0.), (100., 0.), (40., 30.), (100., 80.), (0., 0.)]);
    assert!(recognize(&concave).is_none());
}
