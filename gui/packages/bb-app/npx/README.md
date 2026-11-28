# cloudroom-npx

Run Cloudroom locally with one command:

    npx cloudroom-npx@latest

When the launcher prints its ready block, open the `open` URL it shows, for
example:

    open   http://127.0.0.1:41886/auth/browser?id=...&claim=...

That one-time URL signs this browser in locally by setting the caller cookie, so
open it instead of the bare `http://127.0.0.1:41886` app URL. The link expires
about 30 seconds after it is printed; restart the launcher to get a fresh one.

Press Ctrl+C to stop.
