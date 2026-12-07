use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use std::sync::Arc;

pub const DNS_NAME: &str = "uib.local";
pub(crate) const ALPN: &[u8] = b"uib-room/1";

#[derive(Debug)]
pub enum IdentityError {
    Generate(rcgen::Error),
    Tls(rustls::Error),
}

pub struct Identity {
    cert: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
}

impl Identity {
    pub fn generate() -> Result<Self, IdentityError> {
        let issued = rcgen::generate_simple_self_signed(vec![DNS_NAME.into()])
            .map_err(IdentityError::Generate)?;
        Ok(Self {
            cert: issued.cert.der().clone(),
            key: PrivatePkcs8KeyDer::from(issued.signing_key.serialize_der()).into(),
        })
    }

    /// The full certificate must be transferred via an authenticated out-of-band channel.
    pub fn certificate(&self) -> &[u8] {
        self.cert.as_ref()
    }

    pub(crate) fn server_config(&self) -> Result<Arc<ServerConfig>, IdentityError> {
        let mut config = ServerConfig::builder_with_protocol_versions(&[&rustls::version::TLS13])
            .with_no_client_auth()
            .with_single_cert(vec![self.cert.clone()], self.key.clone_key())
            .map_err(IdentityError::Tls)?;
        config.alpn_protocols = vec![ALPN.to_vec()];
        config.send_tls13_tickets = 0;
        Ok(Arc::new(config))
    }
}

pub(crate) fn client_config(cert: &[u8]) -> Result<Arc<ClientConfig>, IdentityError> {
    let mut roots = RootCertStore::empty();
    roots
        .add(CertificateDer::from(cert.to_vec()))
        .map_err(IdentityError::Tls)?;
    let mut config = ClientConfig::builder_with_protocol_versions(&[&rustls::version::TLS13])
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![ALPN.to_vec()];
    config.resumption = rustls::client::Resumption::disabled();
    Ok(Arc::new(config))
}

pub(crate) fn server_name() -> ServerName<'static> {
    ServerName::try_from(DNS_NAME).expect("constant valid DNS name")
}
