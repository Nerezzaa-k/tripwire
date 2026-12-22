# Tripwire — Keep Decisions Safe

**Tripwire is a Jira app that monitors the assumptions behind team decisions and alerts teams when those assumptions stop being true.**

A Jira issue marked as Done does not necessarily mean the decision behind it is still valid. Dependencies change, deadlines slip, ownership shifts, and plans become outdated.

Tripwire helps teams identify those changes before they turn into bigger problems.

## The Problem

Teams make important decisions based on assumptions about other Jira issues. However, once a decision is recorded, those assumptions are rarely monitored.

For example:
- A project decision depends on another issue being completed before a deadline.
- A decision assumes a particular team member remains responsible.
- A decision depends on a linked issue not being cancelled.

When these assumptions change, the original decision may no longer be safe to follow.

## Our Solution

Tripwire connects Jira decisions to the assumptions they depend on.

It continuously evaluates those conditions and identifies decisions whose assumptions are no longer satisfied.

Instead of simply tracking task status, Tripwire tracks whether the reasoning behind a decision remains valid.

## Key Features

- **Decision Monitoring:** Associate conditions with Jira decisions.
- **Deadline Monitoring:** Check whether linked issues are completed by a specified date.
- **Cancellation Detection:** Verify that dependent issues have not been cancelled.
- **Due-Date Validation:** Check whether linked issue deadlines meet the required date.
- **Ownership Tracking:** Detect changes in the assignee of dependent issues.
- **Broken Decision Visibility:** Mark decisions when monitored assumptions are found to be broken.
- **Manual Rechecking:** Allow teams to check conditions on demand.
- **Scheduled Reconciliation:** Periodically re-evaluate monitored conditions.
- **Rovo Integration:** Provide a conversational way to surface decisions that may no longer be safe.

## Supported Conditions

| Condition | What it checks |
|---|---|
| `done-by` | Linked issue must be completed by a specified date. |
| `not-cancelled` | Linked issue must not be cancelled. |
| `due-not-after` | Linked issue due date must be no later than a specified date. |
| `same-owner` | Linked issue must retain the expected assignee. |

## How It Works

1. Create or identify a decision issue in Jira.
2. Add the Jira issues that the decision depends on.
3. Define the assumptions that must remain true.
4. Tripwire evaluates the conditions.
5. When a monitored assumption breaks, Tripwire marks the decision for review.
6. Teams can inspect the decision and decide whether to accept or revisit it.

## Built With

- Atlassian Forge
- Jira Cloud
- JavaScript
- React
- Node.js
- Forge Custom UI
- Forge Storage / Custom Entities
- Jira REST API
- Forge Events
- Scheduled Triggers
- Rovo

## Architecture

Tripwire uses Atlassian Forge to integrate directly with Jira Cloud.

Its
