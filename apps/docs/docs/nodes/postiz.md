---
title: "Postiz: publish videos and posts to YouTube, TikTok and Instagram"
description: "Use the Postiz node to list channels, upload media, create posts (draft, now or scheduled), list posts and delete posts through your own Postiz server."
---

<div v-pre>

# Postiz

[Postiz](https://postiz.com) is an open-source social media scheduler. The **Postiz** node talks to its Public API,
so a workflow can upload a video and post it to YouTube, TikTok, Instagram and the other platforms your Postiz has
connected. It needs no model: every action is a plain API call.

One node does five things. Pick one under **Action**:

| Action | What it does | Postiz API call |
| --- | --- | --- |
| List channels | Lists the channels (accounts) connected in Postiz, with their ids | `GET /integrations` |
| Upload media | Uploads a file from a URL or from an earlier step; outputs `media` (`id` and `path`) | `POST /upload-from-url` or `POST /upload` |
| Create post | Creates one post per channel: a draft, now or scheduled | `POST /posts` |
| List posts | Lists posts between two dates | `GET /posts` |
| Delete post | Deletes a post (Postiz deletes every post in the same group) | `DELETE /posts/{id}` |

## Before you start

- **A Postiz server.** Follow Postiz's own install docs. Since v2.12 Postiz needs Temporal next to it. Run
  **v2.26.2 or later**: it is a security release.
- **An API key.** In Postiz, open the settings and copy the key from the Public API section. In L2M, save it under
  **Secrets** and pick it on the node as **Postiz API Key Secret**. The key goes in the `Authorization` header as it
  is (no `Bearer`). It is never shown in run data, and it is cut out of error messages.
- **The Base URL.** The API address, not the web app's:
  - self-hosted: `https://<your host>/api/public/v1`
  - Postiz cloud: `https://api.postiz.com/public/v1`

A Postiz on your own network works: the node follows the same outbound rules as the HTTP Request node, so private
addresses are allowed unless your admin turned on `OUTBOUND_DENY_PRIVATE` (then add the Postiz host to
`OUTBOUND_ALLOWLIST`).

## Upload media

**Source** is either:

- **From a URL.** Postiz downloads the file itself. For TikTok the media must be at a **public HTTPS URL**.
- **From a file in this run.** **File data** takes base64 or a base64 `data:` URL from an earlier step, for example
  `{{body}}` from **AWS S3: Get Object** or `{{pdf.base64}}` from **PDF Output**. Set **File name** and **MIME type**
  (such as `video/mp4`). The node sends it as a multipart upload.

The output has `media` with the `id` and `path` Postiz gave the file. A following **Create post** takes it in its
**Media** field as `{{media}}` (or `{{results.<upload node id>.media}}`).

If Postiz itself must download from a private address with Upload from a URL, Postiz refuses it unless its own
`DISABLE_SSRF_PROTECTION` setting is on. You need that only for media on private addresses.

## Create post

- **Post type**: **Draft** (the default: nothing is published), **Publish now** or **Schedule**. A scheduled post
  needs **Date**, an ISO time such as `2026-12-24T10:00:00Z`.
- **Content**: the post text or video description.
- **Media**: the media from Upload media, or JSON for one media object or a list of them.
- **Channels**: one row per channel, with its id (run **List channels** to see them) and its platform. The editor
  shows the settings of the platforms you picked:
  - **YouTube**: a title (2 to 100 characters), visibility (private, unlisted or public; private by default) and
    made for kids. YouTube posts need a video.
  - **TikTok**: privacy (**Only me** by default: until TikTok audits your Postiz app, that is all it allows), comments, duet, stitch, auto-add music, branded content and your own brand, and the
    posting method. **Post directly** publishes. **Send to the TikTok inbox** only puts the video in the TikTok app's
    inbox: nothing is published until you finish it in the app, though Postiz still reports the post as a success.
  - **Instagram** (and Instagram standalone): **Post** or **Story**, and trial reel. There is no separate reel type:
    a video posted as a post becomes a reel.
  - **Other**: for X, LinkedIn and the rest, give the platform's settings as JSON with its `__type`, for example
    `{"__type": "x"}`. The fields each platform takes are in Postiz's API docs.

The output lists the created posts (`postId` and channel per post), with `count` and `type`.

## Limits and errors

Postiz limits API calls per hour: 30 in its shipped compose file (`API_LIMIT`). The node fails with
"rate limit reached (429)" when you go over; wait and run again. One Create post call posts to all its channels, so
put the channels in one node rather than one node each.

Any other error shows the HTTP status and Postiz's own message. A Base URL that points at the web app instead of the
API gives "the answer was not JSON".

## Runs, approvals and replays

The node counts as an outbound write. Destination rules and approvals for outbound calls apply to it, with the host
of its Base URL as the destination. A replay never calls Postiz: the recorded output stands in.

## Template

**Publish a video to YouTube, TikTok and Instagram with Postiz** (in the gallery under Cloud Integrations): a Manual
Trigger with a video URL, caption and title, an Upload media step and a Create post step for three channels. The post
is a draft, so a first run publishes nothing. The workflow is listed as unfinished until both Postiz nodes have a
Base URL and an API key secret, and the post has its channel ids.

## Or use Postiz's own MCP server

Postiz also serves an MCP server at `https://<your host>/mcp`, with the API key as a Bearer token. Check on your
install whether your Postiz version serves it. Register it on the **MCP servers** page to give an agent Postiz tools
instead of using the node.

</div>
