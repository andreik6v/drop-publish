# Publish to Simplenet Drop

GitHub Action that publishes a built static site to Simplenet Drop. GitHub's OIDC token proves which repository is publishing, so there is no secret to store.

Connect the repository first: in the Drop dashboard choose **New site → Publish from GitHub** and copy the workflow file it gives you.

## Usage

```yaml
name: Publish to Drop

on:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write

concurrency:
  group: drop-publish
  cancel-in-progress: false

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - run: npm run build
      - uses: andreik6v/drop-publish@v1
        with:
          link: a1b2c3d4e5f60718
          directory: dist
```

- `permissions: id-token: write` lets the job request short-lived OIDC tokens from GitHub and grants no write access to your repository.
- `cancel-in-progress: false` avoids cancelling an active upload mid-flight (which holds the site's upload lease until cancelled or expired).
- Dotfiles and dotfolders (including `.git` and `.env`) are skipped locally before upload, except `.well-known`.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `link` | Yes | — | Connection ID from your Drop dashboard (16 hex characters). Not a secret. |
| `directory` | Yes | — | Directory containing the built static site (must have `index.html` at its root). |
| `server` | No | `https://drop.simplenet.ro` | Simplenet Drop server origin. |

## Outputs

| Output | Description |
| --- | --- |
| `state` | Final run state reported by Simplenet Drop. |
| `url` | Live site URL, or the preview URL while `state` is `awaiting_confirmation`. |

## Results

| State | Exit | Meaning |
| --- | --- | --- |
| `live` | `0` | This commit is now live. Emits a warning if the site is published while offline (`online: false`). |
| `unchanged` | `0` | Files match what is already live; nothing changed. |
| `awaiting_confirmation` | `0` | First run uploaded as a preview; confirm and publish from the notice link in the Drop dashboard. |
| `superseded` | `0` | A newer workflow run has already published. |
| `needs_review` | `1` | Publication stopped for manual review (for example, a secret was detected). Review it in the Drop dashboard. |
| `failed` | `1` | Publication failed; see the error message. |
| `cancelled` | `1` | The run was cancelled before completing. |

## Security & Rollback

- **Branch protection:** Anyone who can push to the connected branch can publish to the site. Protect the production branch with required reviews and status checks.
- **Rollback:** To roll back to an earlier deployment, use **Restore** in the Simplenet Drop dashboard rather than re-running an old workflow job (older runs return `superseded`).
