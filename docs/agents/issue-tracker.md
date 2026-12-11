# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues in `kanitmann01/port-atlas`. Use the `gh` CLI for all operations, naming the repository explicitly (`-R kanitmann01/port-atlas`) or running inside a clone of it.

## Account check

Two GitHub accounts are logged in on this machine (`kanitmann01` and `kanitmann`). Run `gh auth status` first and stop if the active account is not `kanitmann01`. Every issue, comment and label change must be authored by `kanitmann01`.

## Conventions

- **Create an issue**: `gh issue create -R kanitmann01/port-atlas --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> -R kanitmann01/port-atlas --comments`, filtering comments by `jq` and also fetching labels. The fields `--json` supports are: `assignees`, `author`, `body`, `closed`, `closedAt`, `closedByPullRequestsReferences`, `comments`, `createdAt`, `id`, `isPinned`, `labels`, `milestone`, `number`, `projectCards`, `projectItems`, `reactionGroups`, `state`, `stateReason`, `title`, `updatedAt`, `url`. There is no sub-issue or blocked-by field.
- **List issues**: `gh issue list -R kanitmann01/port-atlas --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> -R kanitmann01/port-atlas --body "..."`
- **Apply / remove labels**: `gh issue edit <number> -R kanitmann01/port-atlas --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> -R kanitmann01/port-atlas --comment "..."`

## Sub-issues

Sub-issue relations are only exposed through GitHub's GraphQL API. The names below were verified against the live schema with `gh api graphql` introspection. Issue node IDs come from `gh issue view <n> --json id --jq .id`.

| Operation | GraphQL name | Input fields |
| --------- | ------------ | ------------ |
| Add | `addSubIssue(input: AddSubIssueInput!)` | `issueId: ID!` (the parent), `subIssueId: ID`, `subIssueUrl: String`, `replaceParent: Boolean`, `clientMutationId: String` |
| Remove | `removeSubIssue(input: RemoveSubIssueInput!)` | `issueId: ID!` (the parent), `subIssueId: ID!`, `clientMutationId: String` |
| Reprioritize | `reprioritizeSubIssue(input: ReprioritizeSubIssueInput!)` | `issueId: ID!`, `subIssueId: ID!`, `afterId: ID`, `beforeId: ID`, `clientMutationId: String` |
| List | `Issue.subIssues: IssueConnection!` | connection fields `nodes`, `edges`, `pageInfo`, `totalCount` |

Add a sub-issue (the payload has `issue`, `subIssue` and `clientMutationId`):

```bash
gh api graphql -f query='
mutation($issueId: ID!, $subIssueId: ID!) {
  addSubIssue(input: {issueId: $issueId, subIssueId: $subIssueId}) {
    issue { number }
    subIssue { number }
  }
}' -f issueId=<parent-node-id> -f subIssueId=<child-node-id>
```

Remove one:

```bash
gh api graphql -f query='
mutation($issueId: ID!, $subIssueId: ID!) {
  removeSubIssue(input: {issueId: $issueId, subIssueId: $subIssueId}) {
    issue { number }
    subIssue { number }
  }
}' -f issueId=<parent-node-id> -f subIssueId=<child-node-id>
```

List them:

```bash
gh api graphql -f query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      subIssues(first: 100) { totalCount nodes { number title } }
    }
  }
}' -f owner=kanitmann01 -f name=port-atlas -F number=<issue-number>
```

## Blocked-by relations

The capability exists. Names verified by introspection:

| Operation | GraphQL name | Input fields |
| --------- | ------------ | ------------ |
| Add | `addBlockedBy(input: AddBlockedByInput!)` | `issueId: ID!` (the blocked issue), `blockingIssueId: ID!` (the issue that blocks it), `clientMutationId: String` |
| Remove | `removeBlockedBy(input: RemoveBlockedByInput!)` | `issueId: ID!`, `blockingIssueId: ID!`, `clientMutationId: String` |
| List | `Issue.blockedBy: IssueConnection!` | issues that block this one |
| List | `Issue.blocking: IssueConnection!` | issues that this one blocks |

Add a blocker (the payload has `issue`, `blockingIssue`, `clientMutationId`):

```bash
gh api graphql -f query='
mutation($issueId: ID!, $blockingIssueId: ID!) {
  addBlockedBy(input: {issueId: $issueId, blockingIssueId: $blockingIssueId}) {
    issue { number }
    blockingIssue { number }
  }
}' -f issueId=<blocked-node-id> -f blockingIssueId=<blocker-node-id>
```

List blockers and dependants:

```bash
gh api graphql -f query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      blockedBy(first: 100) { totalCount nodes { number title } }
      blocking(first: 100) { totalCount nodes { number title } }
    }
  }
}' -f owner=kanitmann01 -f name=port-atlas -F number=<issue-number>
```

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments` then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.
