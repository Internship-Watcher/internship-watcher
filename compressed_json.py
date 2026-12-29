"""Compact JSON values for the database, with a bounded reader."""

import base64
import json
import zlib


def storable_text(text):
    """Whether PostgreSQL can store this text: no NUL and no unpaired surrogate."""
    try:
        text.encode('utf-8')
    except UnicodeEncodeError:
        return False
    return '\x00' not in text


def require_storable_text(value):
    """Raise ValueError as jsonb would, since compression hides bad text from the database."""
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item)
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, str) and not storable_text(item):
            raise ValueError('JSON contains text the database cannot store')


def compress_json(raw):
    return {'zlib_b64': base64.b64encode(zlib.compress(raw)).decode('ascii')}


def decompress_json(value, max_bytes):
    # Neither legacy document uses this one-key envelope.
    if not isinstance(value, dict) or value.keys() != {'zlib_b64'}:
        return value
    payload = value['zlib_b64']
    if not isinstance(payload, str):
        raise ValueError('Invalid base64 payload')
    try:
        compressed = base64.b64decode(payload, validate=True)
    except ValueError:
        raise ValueError('Invalid base64 payload') from None
    stream = zlib.decompressobj()
    try:
        raw = stream.decompress(compressed, max_bytes + 1)
    except zlib.error:
        raise ValueError('Invalid compressed JSON') from None
    if len(raw) > max_bytes:
        raise ValueError('Decompressed JSON too large')
    if not stream.eof:
        raise ValueError('Compressed JSON is truncated')
    if stream.unused_data:
        raise ValueError('Compressed JSON has trailing data')
    try:
        decoded = json.loads(raw.decode('utf-8'))
    except RecursionError:
        raise ValueError('Compressed JSON is nested too deeply') from None
    require_storable_text(decoded)
    return decoded
