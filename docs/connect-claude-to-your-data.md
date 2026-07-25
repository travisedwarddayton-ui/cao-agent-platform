# Connect Claude to your operational data

Ask questions about your business in plain language, inside Claude, and get
answers drawn straight from your own live figures.

No exports. No spreadsheets emailed around. No waiting on someone to build a
report. You ask, and the answer comes back from the same numbers your operations
run on.

## What this gives you

Ask the way you would ask a colleague:

* How did each location do last week
* Which store is furthest below the median, and what is that gap worth
* What are our best selling items this month
* What is our average check, and where is it strongest
* Show me the revenue trend for the last quarter

Claude reads your figures, does the arithmetic, and shows its working. If it
cannot answer something from the data it has, it says so rather than guessing.

Because it is a conversation, the follow up question is the useful part. You are
not limited to a fixed set of reports. Ask why a number moved, then ask what it
would take to close the gap, then ask which day of the week is costing you the
most.

## What you need

* A Claude account on any paid plan. Free accounts can connect one service.
* Your sign in for the operations platform.
* The three values supplied to you separately: a connection address, an
  identifier, and a secret.

## Connecting, step by step

1. Open Claude in your browser and go to **Settings**, then **Connectors**.
2. Choose **Add custom connector**.
3. Enter the connection address you were given. It ends in `/mcp`.
4. Open **Advanced settings** and paste in the identifier and the secret.
5. Save, then choose **Connect**.
6. You will be sent to your operations platform sign in. Sign in as you normally
   would.
7. Approve the connection. Claude returns to your conversation, ready to use.

You only do this once. After that the connection stays available in every new
conversation.

## Asking your first question

Start a new conversation and ask something you already know the answer to. It is
the quickest way to build confidence that the figures line up.

Something like: *how did each location do last week?*

Claude will tell you when it is reading your data, and the figures it reports are
the ones in your system at that moment, not a nightly copy.

## What it can and cannot see

It reads your sales, locations, menu items, daily finance summaries, cash
reconciliation and data quality checks.

It does **not** have access to employee records, wages or shift data. It does not
have access to customer records. It does not have access to anyone's email. Those
are switched off, and turning any of them on is a deliberate decision made on
your side, not something Claude can request.

Everything it does is read only. It can answer questions about your business. It
cannot change anything in it.

## About your credentials

The secret you were given is the equivalent of a password for this connection.
Treat it that way. Keep it out of shared documents and group chats.

If it is ever exposed, or if someone who had it leaves, ask for a new one. Issuing
a replacement takes seconds and immediately stops the old one working.

Each person who connects signs in as themselves, so what they can see follows
their own access, exactly as it does when they sign in to the platform directly.

## If something goes wrong

**The connection fails at the sign in step.** Confirm you are signing in with the
same account you use for the platform itself.

**Claude says it cannot find a connector.** Re-check the connection address. It
must end in `/mcp` with no trailing slash.

**It reports that it has no data for a period.** That is the honest answer rather
than a fault. It will tell you what range it does hold.

**Anything else.** Send us the question you asked and roughly when, and we can
trace it.

## A note on what leaves your system

When you ask a question, the relevant figures are sent to Claude so it can read
them and answer. Nothing is stored by Claude afterwards, and nothing is used to
train anything.

If your agreements place limits on where operational data may be sent, review
this before rolling it out to your team. We are happy to walk through it with you.
