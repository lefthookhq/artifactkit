# Privacy: what a host stores, and a notice you can use

artifactkit is self-hosted, so whoever runs it decides what visitors are told and how long data is kept. This page lists
the personal data the kit can hold and gives you a short notice to adapt. It is a starting point, not legal advice.

## What the kit can store about a person

Only the parts you wire up store anything.

| Feature | Personal data | Where |
| --- | --- | --- |
| Email grants ([collaboration](collaboration.md)) | address, role, optional expiry | `AccessStore` settings |
| Access requests | address, optional name and note, the decision and who made it | `AccessRequestStore` |
| Verification codes | address and a short-lived code | `VerificationCodeStore` |
| Invites (ADR 0009) | address, role, when it was sent, opened and clicked, view count | `InviteStore` |
| Views from an invite | the invite it came from, time, version, a shortened user agent | `InviteStore` |
| Email gate ([gate](gate.md)) | address, artifact, version, time, any consent text | `LeadStore`, and `gate.analytics` if you set it (the address is the event's `distinctId`) |
| Audience analytics ([analytics](analytics.md)) | a viewer key and visit id your host derives, version, time | `AnalyticsStore` |
| Comments ([comments](comments.md)) | author id and display name, text, any declared agent | `CommentStore` |
| Artifact state ([state](state.md)) | whatever a page saves for its visitors | `StateStore` |
| Ownership | the owner's principal id, which is an address if your host uses addresses as ids | `ArtifactStore` |
| Activity and webhooks ([activity](activity.md), [webhooks](webhooks.md)) | who did what and when, by principal id or comment author name | `EventLog`, webhook deliveries |

Also count what sits outside the kit: your mail sender, hosting logs, backups, the telemetry service you connect, and any
AI client a visitor connects. Page HTML can contain personal data too, because authors write it.

## Deleting on request

The notice below promises deletion on request. Before you publish it, make sure you can do it:

1. Confirm the request comes from the address concerned.
2. Call [`erasePerson`](hosting.md#erasing-one-person) from your own code. It removes the address from the stores that key
   data by it, on every artifact. Read the whole result: act on `partial` and `skipped`, and check `retained`, such as
   activity records, by hand. Cover your own tables with a `personRemovalHooks` entry.
3. Delete the contact at your mail sender and telemetry service.
4. Decide what happens to their comments. Deleting them can leave replies without context; replacing the author's name and
   id keeps the thread readable. Say in the notice which one you do.
5. Know how long your backups last, and say so.

[Deleting an artifact](hosting.md#deleting-an-artifact) removes the page and the data the kit sweeps with it. It does not
clear the event log or webhook records, which can still name the person who acted, and it does not remove a person from
other artifacts. `erasePerson` does the second; neither clears those records, so arrange that yourself.

If you would rather promise fixed periods, schedule the deletion first. `LeadStore.prune` does this for leads; nothing in
the kit runs it for you.

## Template: notice for people you share with

Replace everything in `[brackets]`, delete the lines that do not apply, and link it from your sign-in, email gate and
invite messages.

```markdown
# Privacy notice for shared pages

Last updated: [date]

[Company] ("we") uses this service to share pages with people we work with. This notice covers what we keep when
you open, sign in to or comment on one of those pages.

## What we keep

- Your email address, and your name if you give it.
- Which pages were shared with you, and your role on each.
- When we invited you, and when you opened the message or the page.
- [The type of browser or device you used.]
- Your comments, and anything you save on a page.

## Why

To let the right people in, show you what was shared with you, and tell the person who shared it that it was seen.
We do not sell this information. [We do not use it for advertising.]

## Who can see it

- The person who shared the page, and our staff who run the service.
- Everyone with access to a page can see the comments on it, including your name.
- Companies that run parts of the service for us: [hosting provider], [database provider], [email provider].

If you connect an AI assistant, it can read the pages and comments it is allowed to open. Its provider's own terms
cover what happens to them after that.

## How long we keep it, and how to have it deleted

We keep this information until you ask us to delete it. Email [privacy contact] from the address we used to reach you.
We will delete it within [30 days], and your access ends when we do.

[Your comments stay so that others can follow the discussion, but your name is removed from them.]
[Copies in backups are overwritten within [period].] We may keep what the law requires us to keep.

You can also ask for a copy of your information, or ask us to correct it.

## Contact

[Company legal name], [postal address], [privacy contact]
```

## When you need more than this

A short notice is not a full privacy policy or a contract. These are maintained by lawyers and free to adapt:

- [General Legal's privacy policies](https://github.com/General-Legal/legal-templates), a US version and a GDPR version,
  in the public domain (CC0 1.0).
- [Common Paper's Data Processing Agreement](https://commonpaper.com/standards/data-processing-agreement/) for customers
  who need one from you (CC BY 4.0, so keep the attribution). Common Paper does not publish a privacy policy.

Laws such as the GDPR and US state privacy acts can require more than this notice says, including a legal basis, response
deadlines and limits on how long you keep data. Ask a lawyer if they apply to you.
