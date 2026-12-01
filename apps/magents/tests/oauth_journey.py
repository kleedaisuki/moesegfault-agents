from __future__ import annotations
import argparse
import base64
import datetime
import hashlib
import http.server
import ipaddress
import json
import os
from pathlib import Path
import ssl
import subprocess
import threading
from typing import Any
import urllib.parse
import urllib.request
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from oauth_cases import CASES, SigningCase
from oauth_platform import assert_native_credential, cleanup_fixture_credential, set_fixture_metadata, trust_fixture_certificate

PROJECT: Path = Path(__file__).resolve().parents[3]
ROOT: Path = PROJECT / '.temp' / 'cli-oauth-fixture'
ROOT.mkdir(parents=True, exist_ok=True)
parser: argparse.ArgumentParser = argparse.ArgumentParser(description='Exercise the CLI against a TLS OIDC issuer and an isolated native Secret Service.')
parser.add_argument('--binary', type=Path, default=PROJECT / '.temp' / 'cli-native' / 'magents')
parser.add_argument('--reference', type=Path, help='Also observe the native credentials with an archived CLI')
parser.add_argument('--case', choices=CASES, default='default')
parser.add_argument('--expect', choices=('accepted', 'rejected'), default='accepted')
args: argparse.Namespace = parser.parse_args()
if os.name != 'nt' and os.environ.get('MAGENTS_OAUTH_FIXTURE_SESSION') != '1':
    fixture_env: dict[str, str] = dict(os.environ)
    fixture_env.update({'MAGENTS_OAUTH_FIXTURE_SESSION':'1', 'HOME':str(ROOT / 'home'), 'XDG_DATA_HOME':str(ROOT / 'data')})
    (ROOT / 'home').mkdir(exist_ok=True)
    reference_args: list[str] = ['--reference', str(args.reference.resolve())] if args.reference else []
    result: subprocess.CompletedProcess[bytes] = subprocess.run(['dbus-run-session', '--', os.sys.executable, str(Path(__file__).resolve()), '--binary', str(args.binary.resolve()), '--case', args.case, '--expect', args.expect, *reference_args], env=fixture_env)
    raise SystemExit(result.returncode)
if os.name != 'nt':
    subprocess.run(['gnome-keyring-daemon','--unlock','--components=secrets'], input=b'fixture-password', check=True)
TLS_KEY: rsa.RSAPrivateKey = rsa.generate_private_key(public_exponent=65537, key_size=2048)
CA_KEY: rsa.RSAPrivateKey = rsa.generate_private_key(public_exponent=65537, key_size=2048)
CERT: Path = ROOT / 'issuer.pem'
CA_CERT: Path = ROOT / 'issuer-ca.pem'
KEY_PATH: Path = ROOT / 'issuer-key.pem'
NAME: x509.Name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, '127.0.0.1')])
CA_NAME: x509.Name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'magents isolated OAuth fixture')])
NOW: datetime.datetime = datetime.datetime.now(datetime.timezone.utc)
CA_CERT.write_bytes(x509.CertificateBuilder().subject_name(CA_NAME).issuer_name(CA_NAME).public_key(CA_KEY.public_key()).serial_number(x509.random_serial_number()).not_valid_before(NOW-datetime.timedelta(days=1)).not_valid_after(NOW+datetime.timedelta(days=1)).add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True).sign(CA_KEY, hashes.SHA256()).public_bytes(serialization.Encoding.PEM))
CERT.write_bytes(x509.CertificateBuilder().subject_name(NAME).issuer_name(CA_NAME).public_key(TLS_KEY.public_key()).serial_number(x509.random_serial_number()).not_valid_before(NOW-datetime.timedelta(days=1)).not_valid_after(NOW+datetime.timedelta(days=1)).add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), critical=False).add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True).sign(CA_KEY, hashes.SHA256()).public_bytes(serialization.Encoding.PEM))
KEY_PATH.write_bytes(TLS_KEY.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
trust_fixture_certificate(CA_CERT)
CASE: SigningCase = SigningCase(args.case)
STATE: dict[str, Any] = {'refresh': 0}

def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip('=')

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass
    def send_json(self, value: object) -> None:
        raw = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self) -> None:
        if self.path == '/.well-known/openid-configuration':
            self.send_json({'issuer': STATE['issuer'], 'authorization_endpoint': STATE['issuer']+'/authorize', 'token_endpoint': STATE['issuer']+'/token', 'jwks_uri': STATE['issuer']+'/jwks', 'response_types_supported':['code'], 'subject_types_supported':['public'], 'id_token_signing_alg_values_supported': CASE.metadata_algorithms()})
        elif self.path == '/jwks':
            self.send_json(CASE.jwks(bool(STATE.get('exchanged'))))
        elif self.path == '/v1/models':
            assert self.headers['Authorization'] == 'Bearer access-new', self.headers
            self.send_json({'object':'list','data':[]})
        else:
            self.send_error(404)
    def do_POST(self) -> None:
        fields = urllib.parse.parse_qs(self.rfile.read(int(self.headers['Content-Length'])).decode())
        if fields['grant_type'] == ['authorization_code']:
            assert fields['code'] == ['fixture-code']
            assert b64(hashlib.sha256(fields['code_verifier'][0].encode()).digest()) == STATE['authorization']['code_challenge'][0]
            assert fields['redirect_uri'] == STATE['authorization']['redirect_uri']
            access = 'access-old'
            STATE['exchanged'] = True
            jwt = CASE.id_token(STATE['issuer'], STATE['authorization']['nonce'][0], access)
            self.send_json({'access_token':access,'token_type':'Bearer','refresh_token':'refresh-old','expires_in':1,'id_token':jwt})
        else:
            assert fields['grant_type'] == ['refresh_token']
            assert fields['refresh_token'] == ['refresh-old']
            STATE['refresh'] += 1
            self.send_json({'access_token':'access-new','token_type':'Bearer','refresh_token':'refresh-new','expires_in':3600})

server: http.server.ThreadingHTTPServer = http.server.ThreadingHTTPServer(('127.0.0.1',0), Handler)
context: ssl.SSLContext = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(CERT, KEY_PATH)
server.socket = context.wrap_socket(server.socket,server_side=True)
STATE['issuer'] = f'https://127.0.0.1:{server.server_address[1]}'
cleanup_fixture_credential(STATE['issuer'])
threading.Thread(target=server.serve_forever,daemon=True).start()
env: dict[str,str] = dict(os.environ)
env.pop('MAGENTS_API_KEY',None)
env.update({'SSL_CERT_FILE':str(CA_CERT),'MAGENTS_OAUTH_TEST_CA':str(CA_CERT),'MAGENTS_OIDC_ISSUER':STATE['issuer'],'MAGENTS_OIDC_CLIENT_ID':'native-fixture','MAGENTS_OIDC_REDIRECT_URI':'http://127.0.0.1/callback'})
binary: Path = args.binary.resolve()
command: list[str] = (['dotnet',str(binary)] if binary.suffix == '.dll' else [str(binary)]) + ['--api-url',STATE['issuer']]

def reference_status(expected: str, code: int = 0) -> None:
    if args.reference is None:
        return
    observed = subprocess.run([str(args.reference.resolve()), '--api-url', STATE['issuer'], 'auth', 'status'],
                              env=env, capture_output=True, text=True, timeout=20)
    assert observed.returncode == code, (observed.stdout, observed.stderr)
    assert expected in (observed.stdout if code == 0 else observed.stderr), (observed.stdout, observed.stderr)

def login_once(accepted: bool = True) -> None:
    login: subprocess.Popen[str] = subprocess.Popen(command+['auth','login','--no-browser'],env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    assert login.stdout is not None
    url: str = login.stdout.readline().strip()
    assert url.startswith(STATE['issuer']+'/authorize?'), (url, login.stderr.read() if login.stderr else '')
    STATE['authorization'] = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    authorization: dict[str, list[str]] = STATE['authorization']
    callback: str = authorization['redirect_uri'][0]+'?'+urllib.parse.urlencode({'state':authorization['state'][0],'iss':STATE['issuer'],'code':'fixture-code'})
    try:
        with urllib.request.urlopen(callback,timeout=10) as response:
            status_code = response.status
    except urllib.error.HTTPError as error:
        status_code = error.code
    out, err = login.communicate(timeout=10)
    assert status_code == (200 if accepted else 400), (status_code, out, err)
    assert login.returncode == (0 if accepted else 1), (out, err)
    if accepted:
        assert 'Logged in.' in out
    else:
        assert 'Logged in.' not in out
        print(f'Rejection detail ({args.case}): {err.strip()}')

if args.expect == 'rejected':
    login_once(accepted=False)
    assert_native_credential(STATE['issuer'], None)
    status = subprocess.run(command+['auth','status'],env=env,capture_output=True,text=True,timeout=10)
    assert status.returncode == 1 and 'Not logged in' in status.stderr, (status.stdout, status.stderr)
    server.shutdown()
    print(f'PASS: TLS OIDC {args.case} rejected without storing a credential')
    raise SystemExit(0)

login_once()
assert_native_credential(STATE['issuer'], 'refresh-old')
reference_status('Login expired')
if os.name == 'nt':
    metadata = set_fixture_metadata(STATE['issuer'])
    login_once()
    assert_native_credential(STATE['issuer'], 'refresh-old', metadata)
    reference_status('Login expired')
status: subprocess.CompletedProcess[str] = subprocess.run(command+['auth','status'],env=env,capture_output=True,text=True,timeout=10)
assert status.returncode == 0 and status.stdout == 'Login expired\n',(status.stdout,status.stderr)
models: subprocess.CompletedProcess[str] = subprocess.run(command+['models'],env=env,capture_output=True,text=True,timeout=10)
assert models.returncode == 0,(models.stdout,models.stderr)
assert STATE['refresh'] == 1
assert_native_credential(STATE['issuer'], 'refresh-new')
reference_status('Logged in')
status = subprocess.run(command+['auth','status'],env=env,capture_output=True,text=True,timeout=10)
assert status.returncode == 0 and status.stdout == 'Logged in\n'
logout: subprocess.CompletedProcess[str] = subprocess.run(command+['auth','logout'],env=env,capture_output=True,text=True,timeout=10)
assert logout.returncode == 0,(logout.stdout,logout.stderr)
assert_native_credential(STATE['issuer'], None)
reference_status('Not logged in', 1)
status = subprocess.run(command+['auth','status'],env=env,capture_output=True,text=True,timeout=10)
assert status.returncode == 1 and 'Not logged in' in status.stderr
server.shutdown()
print(f'PASS: TLS OIDC {args.case} + PKCE + {CASE.algorithm}/nonce/at_hash + native credential storage + refresh + authenticated API + logout')
