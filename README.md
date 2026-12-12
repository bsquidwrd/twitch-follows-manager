# Ink Sweep

A browser-only tool for reviewing the Twitch channels you follow and working through unfollowing the ones you no longer watch.

## Status

Early development. See Development below to run it locally.

## Features

- Log in with Twitch and see every channel you follow, with its profile picture, username, offline image, follow date, and how long you've followed it.
- See which channels are live right now, and filter the list to live or offline channels.
- Search by username, sort by follow date, and choose how many channels to show per page.
- See each channel's latest VOD with its date, or "No VODs" when there isn't one.
- Follows, the unfollow queue, and history each have their own tab. The Queue tab shows how far along you are from any tab.
- Select channels, review them in the Queue tab, then work through them one at a time. The queue opens each channel in a new tab, then checks that the unfollow went through before marking it done.
- Keep a history of past queues, and search it by display name or login to find and re-follow a channel later.
- Clear all saved data with one button.

## Supported devices

Desktop browsers are the main target. The app also works on mobile, where the unfollow queue opens each channel in the Twitch app and picks up where you left off when you come back.

## Privacy

The full policy is at [follows.bsquidwrd.dev/privacy.html](https://follows.bsquidwrd.dev/privacy.html).

- **No server.** The app is a static page on GitHub Pages. Your browser sends your login token and API requests directly to Twitch, and nothing goes to the people who run Ink Sweep.
- **No tracking.** No analytics, cookies, or third-party scripts, fonts, or CDNs. Everything is served from this repo. The only outside requests go to Twitch, for the API and for channel images.
- **Read-only access.** The only permission requested is `user:read:follows`. The app cannot follow, unfollow, chat, or change anything on your account.
- **Local storage only.** Your login, the channels you have selected, any unfinished queue, and queue history are saved in your browser so they survive restarts. "Clear all" removes everything the app has stored.
- **Isolated domain.** The app runs on its own subdomain, so no other site shares its storage.

## Why unfollowing is manual

Twitch removed the API endpoints for following and unfollowing channels in July 2021. No app using the official API can unfollow on your behalf. The queue keeps the manual step as quick as possible: one click to open the channel, one click on Unfollow, and the app tracks the rest.

## How it works

- Hosted on GitHub Pages at `https://follows.bsquidwrd.dev/`.
- Signs in with Twitch's OAuth PKCE flow, which is built for apps without a server.
- Uses these Twitch API endpoints:
  - Get Followed Channels: the follow list, follow dates, and unfollow checks.
  - Get Users: usernames, profile pictures, and offline images.
  - Get Streams: live status.
  - Get Videos: each channel's latest VOD.

## Development

The app is plain HTML, CSS, and JavaScript modules with no build step and no dependencies. Serve the repo root on port 8080 and open `http://localhost:8080/`. Use exactly that URL: it is the registered Twitch redirect URI, so `127.0.0.1` or another port will fail to sign in.

```bash
python3 -m http.server 8080
```

Run the unit tests with Node's built-in test runner:

```bash
node --test
```

See [docs/architecture.md](docs/architecture.md) for what each module owns and how the views plug in.

## License

[AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html)
