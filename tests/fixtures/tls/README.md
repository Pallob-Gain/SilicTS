# Public TLS test identity

These certificates and the private key are public fixtures for loopback tests.
They are not credentials for a deployed device. The test CA signs the localhost
server certificate with `localhost` and `127.0.0.1` subject alternative names.
Tests cover valid trust, wrong hostnames, untrusted issuers, and expired validity.
