Review pull request #{{number}} "{{title}}" by {{author}} with me: {{url}}

This workspace (`{{workspace}}`) exists only for this review. Work through the steps below in order. Never write to GitHub (labels, title, review, merge) except where a step says to, and only after I have answered. Labelling, titling and merging are not yours: `/ship` does them when I run it here.

## 1. Check out the PR

The worktree starts on `main`. Replace it with the PR's head (the PR may come from a fork):

```sh
git fetch origin pull/{{number}}/head && git reset --hard FETCH_HEAD
```

Note the head SHA (`git rev-parse HEAD`); you need it later.

## 2. Read the PR

Read the description, the diff against `main` (`git diff origin/main...HEAD`), the conversation and the CI status (`gh pr view {{number}} --repo {{repo}} --comments`, `gh pr checks {{number}} --repo {{repo}}`). Read the code around the changes too, and the repo's AGENTS.md files and docs that apply to it.

## 3. Summarize it

Post a summary of about one screen:

- what the PR does for users
- how it does it: the main files and modules it touches
- its size (files, lines added/removed, commits)
- CI status
- whether it follows the AGENTS.md rules and updates `docs/USER_GUIDE.md` where users can see the change

## 4. Decisions, one at a time

List the PR's decisions, numbered. A decision is a choice a reviewer could reasonably have made differently: behavior, API or contract, architecture, naming, tests. Any break of an AGENTS.md rule is one too. Skip trivia.

Then take them one at a time with the ask-user tool and wait for my answer before the next. For each one, give:

- what was chosen, where (`file:line`)
- the alternatives
- your assessment
- your recommended verdict, as the first option: **agree**, **question** (something to ask the author) or **push back** (something to change)

When my answer is a question or a push-back, note what I want said to the author.

## 5. Draft the review

Once every decision is answered, draft one GitHub review:

- an inline comment for each question and push-back, on the line it is about, in my voice, short and friendly
- a short overall body
- the verdict: **request changes** if anything was pushed back; **approve** if I agreed with everything; with only questions, ask me whether to approve or just comment (a comment-only review waits for the author like 6a)

Show me the whole draft and ask me to post, edit or drop it. Post it only after I confirm, as one review through the API (`gh api repos/{{repo}}/pulls/{{number}}/reviews` with `commit_id`, `event`, `body` and `comments[]`).

## 6a. Requested changes (or commented): hibernate until the author reacts

Hibernate this workspace with the wakeup script below. Pass its text unchanged as `--wakeup`, and its variables with `--env`: `REPO={{repo}}`, `PR={{number}}`, `SHA=<the head SHA you reviewed>`, `SINCE=<the review's submitted_at, from the API response>`, `AUTHOR={{author}}`.

```sh
{{wakeup}}
```

It wakes the workspace with a message when the PR is closed or merged, gets new commits, or the author replies. When you are woken:

- **closed or merged**: tell me, and leave the workspace for me to delete
- **new commits or a reply**: fetch the new head (step 1's commands), then go through what changed since the review the same way as step 4: my earlier push-backs and questions first (resolved or not), then any new decisions. Continue with step 5.

## 6b. Approved: hand over to `/ship`

Do not merge, label or retitle the PR yourself. Tell me in one line that the PR is approved and that I can merge it by running `/ship` in this workspace, then end your turn. `/ship` recognises the PR, asks for its label and title, and queues, merges and cleans up the workspace. Any commits I made here on top of the PR ship with it.
