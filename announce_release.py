"""Post a published release's Announcement section to Discord. Run by .github/workflows/announce.yml."""
import json
import os
import re
from pathlib import Path

import requests

MAX_LENGTH = 2000  # Discord's limit for one message


def announcement(notes):
    """The text under "### Announcement", up to the next heading. Empty when there is nothing to post."""
    lines = (notes or '').splitlines()
    start = next((i for i, line in enumerate(lines) if line.strip() == '### Announcement'), None)
    if start is None:
        return ''
    text = []
    for line in lines[start + 1:]:
        if re.match(r'#{1,3} ', line):
            break
        text.append(line)
    return '\n'.join(text).strip()


def main():
    release = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_text(encoding='utf-8'))['release']
    text = announcement(release['body'])
    if not text or release.get('prerelease'):
        print(f"{release['tag_name']}: nothing to announce.")
        return
    if len(text) > MAX_LENGTH:
        raise SystemExit(f'The announcement has {len(text)} characters. Discord allows {MAX_LENGTH}.')
    url = os.environ.get('DISCORD_ANNOUNCE_WEBHOOK', '').strip()
    if not url.startswith('https://discord.com/api/webhooks/'):
        raise SystemExit('DISCORD_ANNOUNCE_WEBHOOK is missing or is not a Discord webhook link.')
    # Anyone with the link can post, so errors never include it.
    try:
        status = requests.post(url, params={'wait': 'true'}, timeout=20, allow_redirects=False,
                               json={'content': text, 'allowed_mentions': {'parse': []}, 'flags': 4}).status_code
    except requests.RequestException as error:
        raise SystemExit(f'Could not reach Discord ({type(error).__name__}). Check the channel before running this again.') from None
    if status != 200:
        raise SystemExit(f'Discord answered HTTP {status}. Check the channel before running this again.')
    print(f"{release['tag_name']}: announced.")


if __name__ == '__main__':
    main()
