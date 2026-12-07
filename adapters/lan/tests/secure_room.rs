use std::fs;
use std::net::{Ipv4Addr, SocketAddr};
use std::thread;
use uib_board::journal::JournaledBoard;
use uib_board::protocol::Message;
use uib_board::runtime::RoomRuntime;
use uib_board::session::Role;
use uib_board::{Point, Stroke};
use uib_lan::connection::{Client, Host};
use uib_lan::identity::Identity;

#[test]
fn pinned_tls_room_accepts_one_invite_and_commits_over_real_tcp() {
    let dir = std::env::temp_dir().join(format!("uib-tls-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("room");
    let identity = Identity::generate().unwrap();
    let wrong = Identity::generate().unwrap();
    let journal = JournaledBoard::open(&path).unwrap();
    let room = RoomRuntime::new(1, journal).unwrap();
    let mut host = Host::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)), &identity, room).unwrap();
    let invite = host.issue(7, Role::Editor, 60_000, 60_000).unwrap();
    let address = host.address().unwrap();
    let certificate = identity.certificate().to_vec();
    let wrong_certificate = wrong.certificate().to_vec();
    let token = *invite.secret();
    let worker = thread::spawn(move || {
        assert!(host.accept().is_err()); // wrong server certificate: no invitation consumed
        let mut connection = host.accept().unwrap();
        assert!(host.receive(&mut connection).unwrap());
        assert_eq!(host.diagnostics().durable_strokes, 1);
        drop(connection);
        assert!(host.accept().is_err()); // single-use token cannot be redeemed again
        host.revoke(7);
    });
    assert!(Client::connect(address, &wrong_certificate, &token).is_err());
    let mut client = Client::connect(address, &certificate, &token).unwrap();
    let packet = Message::Stroke {
        room: 1,
        stroke: Stroke {
            id: 8,
            points: vec![Point { x: 2.0, y: 3.0 }],
            rgba: [0, 0, 0, 255],
            width: 2.0,
        },
    }
    .encode()
    .unwrap();
    client.send(&packet).unwrap();
    let ack = client.receive().unwrap().unwrap();
    assert_eq!(
        Message::decode(&ack).unwrap(),
        Message::DurableAck {
            room: 1,
            stroke_id: 8
        }
    );
    drop(client);
    assert!(Client::connect(address, &certificate, &token).is_err());
    worker.join().unwrap();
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
