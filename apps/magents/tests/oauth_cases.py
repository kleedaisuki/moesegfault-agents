"""Synthetic OIDC inputs for the exact archived CLI's RS256 verification contract."""
from __future__ import annotations

import base64
import hashlib
import json
import time
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

CASES: tuple[str, ...] = (
    'default', 'es256', 'metadata-disallows-rs256', 'untrusted-audience',
    'future-iat', 'future-nbf', 'azp-other', 'missing-iat', 'unexpected-typ',
    'jose-cty', 'jose-crit', 'bad-at-hash', 'jwk-use-enc', 'jwk-alg-es256',
    'kid-mismatch', 'ambiguous-keys', 'unknown-key-before-valid',
    'optional-jwk-fields-omitted', 'typ-jwt', 'typ-jose', 'self-audience-array',
    'missing-at-hash', 'missing-iat-null', 'fractional-iat', 'fractional-exp',
    'jwks-snapshot',
)


ACCEPTED_CASES: frozenset[str] = frozenset({
    'default', 'future-iat', 'future-nbf', 'azp-other', 'unknown-key-before-valid',
    'optional-jwk-fields-omitted', 'typ-jwt', 'typ-jose', 'self-audience-array',
    'missing-at-hash', 'fractional-iat', 'fractional-exp', 'jwks-snapshot',
})


def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip('=')


def integer(value: int, length: int | None = None) -> str:
    return b64(value.to_bytes(length or (value.bit_length() + 7) // 8, 'big'))


class SigningCase:
    def __init__(self, case: str) -> None:
        self.case = case
        self.rsa = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.ec = ec.generate_private_key(ec.SECP256R1())
        self.algorithm = 'ES256' if case == 'es256' else 'RS256'

    def metadata_algorithms(self) -> list[str]:
        return ['ES256'] if self.case == 'metadata-disallows-rs256' else [self.algorithm]

    def jwks(self, after_exchange: bool = False) -> dict[str, Any]:
        if self.case == 'jwks-snapshot' and after_exchange:
            return {'keys': []}
        if self.algorithm == 'ES256':
            point = self.ec.public_key().public_numbers()
            key: dict[str, Any] = {'kty': 'EC', 'kid': 'fixture', 'alg': 'ES256',
                                   'use': 'sig', 'crv': 'P-256',
                                   'x': integer(point.x, 32), 'y': integer(point.y, 32)}
        else:
            public = self.rsa.public_key().public_numbers()
            key = {'kty': 'RSA', 'kid': 'fixture', 'alg': 'RS256', 'use': 'sig',
                   'n': integer(public.n), 'e': integer(public.e)}
        if self.case == 'jwk-use-enc':
            key['use'] = 'enc'
        if self.case == 'jwk-alg-es256':
            key['alg'] = 'ES256'
        if self.case == 'kid-mismatch':
            key['kid'] = 'other'
        if self.case == 'optional-jwk-fields-omitted':
            key.pop('alg')
            key.pop('use')
        keys: list[dict[str, Any]] = [key]
        if self.case == 'ambiguous-keys':
            keys.append(dict(key))
        if self.case == 'unknown-key-before-valid':
            keys.insert(0, {'kty': ['not-a-key-type'], 'kid': 'ignored'})
        return {'keys': keys}

    def id_token(self, issuer: str, nonce: str, access: str) -> str:
        claims: dict[str, Any] = {
            'iss': issuer, 'aud': 'native-fixture', 'sub': 'fixture-user', 'nonce': nonce,
            'exp': int(time.time()) + 120, 'iat': int(time.time()),
            'at_hash': b64(hashlib.sha256(access.encode()).digest()[:16]),
        }
        header: dict[str, Any] = {'alg': self.algorithm, 'kid': 'fixture'}
        if self.case == 'untrusted-audience':
            claims['aud'] = ['native-fixture', 'untrusted-client']
        if self.case == 'self-audience-array':
            claims['aud'] = ['native-fixture', 'native-fixture']
        if self.case == 'fractional-iat':
            claims['iat'] = time.time() + 0.25
        if self.case == 'fractional-exp':
            claims['exp'] = time.time() + 120.25
        if self.case == 'future-iat':
            claims['iat'] = int(time.time()) + 3600
        if self.case == 'future-nbf':
            claims['nbf'] = int(time.time()) + 3600
        if self.case == 'azp-other':
            claims['azp'] = 'other-client'
        if self.case == 'missing-iat':
            claims.pop('iat')
        if self.case == 'missing-iat-null':
            claims['iat'] = None
        if self.case == 'unexpected-typ':
            header['typ'] = 'unexpected'
        if self.case == 'typ-jwt':
            header['typ'] = 'APPLICATION/JWT'
        if self.case == 'typ-jose':
            header['typ'] = 'jose'
        if self.case == 'jose-cty':
            header['cty'] = 'JWT'
        if self.case == 'jose-crit':
            header['crit'] = []
        if self.case == 'bad-at-hash':
            claims['at_hash'] = 'invalid'
        if self.case == 'missing-at-hash':
            claims.pop('at_hash')
        signed = b64(json.dumps(header).encode()) + '.' + b64(json.dumps(claims).encode())
        if self.algorithm == 'ES256':
            encoded = self.ec.sign(signed.encode(), ec.ECDSA(hashes.SHA256()))
            r, s = decode_dss_signature(encoded)
            signature = r.to_bytes(32, 'big') + s.to_bytes(32, 'big')
        else:
            signature = self.rsa.sign(signed.encode(), padding.PKCS1v15(), hashes.SHA256())
        return signed + '.' + b64(signature)
