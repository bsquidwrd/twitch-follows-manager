# Ink Sweep

A browser-only tool for reviewing the Twitch channels you follow and working through unfollowing the ones you no longer watch.

## Status

Early development. See Development below to run it locally.

## Features

- Log in with Twitch and see every channel you follow, with their profile picture, username, offline image, follow date, and how long you've followed them.
- See which channels are live right now, and filter the list to live or offline channels.
- Search by username, sort by follow date, and switch between a detailed list and a grid of small squares.
- Select every channel that matches your search and filter at once.
- Load each channel's latest VOD and its date when you want them, or see "No VODs" when there isn't one. This can take a few seconds, or longer if you follow a lot of channels.
- Follows, the unfollow queue, and history each have their own tab. The Queue tab shows how far along you are from any tab.
- Select channels, review them in the Queue tab, then work through them one at a time. The queue opens each channel in a new tab, then checks that the unfollow went through before marking them done.
- Or let the queue unfollow for you. Automatic mode is optional: it blocks each channel, which makes you both unfollow each other, then unblocks them unless you choose to keep them blocked. You can stop it at any time.
- Block or unblock channels from your history.
- Keep a history of past queues, and search it by display name or login to find and re-follow a channel later.
- Export your history to a file, and import it again after a browser reset or on another device.
- Sign out to delete all saved data and remove the app's access to your Twitch account.

## Supported devices

Desktop browsers are the main target. The app also works on mobile, where the unfollow queue opens each channel in the Twitch app and picks up where you left off when you come back.

## Privacy

The full policy is at [follows.bsquidwrd.dev/privacy.html](https://follows.bsquidwrd.dev/privacy.html).

- **No server.** The app is a static page on GitHub Pages. Your browser sends your login token and API requests directly to Twitch, and nothing goes to the people who run Ink Sweep.
- **No tracking.** No analytics, cookies, or third-party scripts, fonts, or CDNs. Everything is served from this repo. The only outside requests go to Twitch, for the API and for channel images.
- **Read-only by default.** Signing in asks only for `user:read:follows`, which cannot change anything on your account. Automatic unfollowing and the Block and Unblock buttons also need `user:manage:blocked_users`. The app asks for it the first time you use one of them, and you can go back to read-only access later.
- **Local storage only.** Your login, the channels you have selected, any unfinished queue, and queue history are saved in your browser so they survive restarts. "Sign out" removes everything the app has stored.
- **Isolated domain.** The app runs on its own subdomain, so no other site shares its storage.

## Manual and automatic unfollowing

Twitch removed the API endpoints for following and unfollowing channels in July 2021, so no app using the official API can unfollow a channel directly. There are two ways to work through a queue:

- **Manual (the default).** One click to open the channel, one click on Unfollow, and the app tracks the rest. It never blocks anyone.
- **Automatic.** The app blocks each channel, checks that the follow is gone, then unblocks them unless you ticked "Keep blocked". Blocking makes you both unfollow each other: you stop following them, and if they follow you, they stop following you. Unblocking does not bring either follow back. Channels you had already blocked stay blocked. If a run is interrupted, the app offers to finish it on your next visit.

## How it works

- Hosted on GitHub Pages at `https://follows.bsquidwrd.dev/`.
- Signs in with Twitch's OAuth PKCE flow, which is built for apps without a server.
- Uses these Twitch API endpoints:
  - Get Followed Channels: the follow list, follow dates, and unfollow checks.
  - Get User Block List, Block User, and Unblock User: automatic unfollowing, and Block and Unblock in History. Only with the extra permission.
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
