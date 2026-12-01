import type { Config, Repo } from "./config.ts";
import { type Action, assigneesOf, issueLink, mentions, NAME, ORG, octokit } from "./github.ts";

export const RESPONSE_LABEL = "response-time";

// Opening line of the comments that remind the maintainers, after their mentions
const REMINDER = "these requests need a first response:";

type Status = "due" | "overdue";
export type Item = { number: number; title: string; url: string; opened: string; status: Status };
type Tracker = {
  number: number;
  title: string;
  created_at: string;
  body?: string | null;
  assignees?: { login: string }[] | null;
};

export function trackerTitle(name: string): string {
  return `${name}: external requests awaiting first response`;
}

// Associations GitHub assigns to people who answer on behalf of the organization
const INTERNAL = new Set<string | undefined>(["OWNER", "MEMBER", "COLLABORATOR"]);

// Whether a request opened at the given time needs attention, counting Monday to Friday without public holidays
export function responseStatus(opened: Date, now: Date, responseDays: number, warningDays: number): Status | undefined {
  let elapsed = 0;
  const day = new Date(Date.UTC(opened.getUTCFullYear(), opened.getUTCMonth(), opened.getUTCDate() + 1));
  for (; day <= now; day.setUTCDate(day.getUTCDate() + 1)) {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) {
      elapsed++;
    }
  }
  const remaining = responseDays - elapsed;
  if (remaining < 0) {
    return "overdue";
  }
  return remaining <= warningDays ? "due" : undefined;
}

// External requests that are close to or past the deadline and have no reply from a member yet
export async function unansweredItems(repo: Repo, responseDays: number, warningDays: number): Promise<Item[]> {
  const target = { owner: ORG, repo: repo.name };
  const items: Item[] = [];
  const now = new Date();
  const open = await octokit.paginate(octokit.rest.issues.listForRepo, { ...target, state: "open" });
  for (const request of open) {
    // Only requests from people outside the organization count, bots are not people
    if (INTERNAL.has(request.author_association) || request.user?.type === "Bot") {
      continue;
    }
    const status = responseStatus(new Date(request.created_at), now, responseDays, warningDays);
    if (!status) {
      continue;
    }

    // A comment or a review by a member counts as the first response, a bot reply does not
    const replies = [
      ...(request.comments > 0
        ? await octokit.paginate(octokit.rest.issues.listComments, { ...target, issue_number: request.number })
        : []),
      ...(request.pull_request
        ? await octokit.paginate(octokit.rest.pulls.listReviews, { ...target, pull_number: request.number })
        : []),
    ];
    if (replies.some((reply) => INTERNAL.has(reply.author_association) && reply.user?.type !== "Bot")) {
      continue;
    }

    // GitHub's redirect host keeps the link working without adding a reference to the request's timeline
    items.push({
      number: request.number,
      title: request.title,
      url: request.html_url.replace("https://github.com/", "https://redirect.github.com/"),
      opened: request.created_at.slice(0, 10),
      status,
    });
  }
  return items;
}

// Whether overdue requests need another reminder, counted in calendar days since the last one
export function reminderDue(lastReminder: string, today: string, reminderDays: number): boolean {
  return (Date.parse(today) - Date.parse(lastReminder)) / 86_400_000 >= reminderDays;
}

// Strikes through the requests of a reminder that no longer wait, and tells whether none of them does
export function strikeAnswered(body: string, waiting: Set<number>): { body: string; outdated: boolean } {
  const lines = body.split("\n").map((line) => {
    const number = line.match(/^- \[#(\d+)\]/)?.[1];
    return number && !waiting.has(Number(number)) ? `- ~~${line.slice(2)}~~` : line;
  });
  return { body: lines.join("\n"), outdated: !lines.some((line) => line.startsWith("- [#")) };
}

// Keeps one tracking issue per repository and mentions the maintainers when a request changes its status, and again while requests stay overdue
export async function planResponse(repo: Repo, config: Config, trackers: Tracker[], items: Item[]): Promise<Action[]> {
  const target = { owner: ORG, repo: NAME };
  const title = trackerTitle(repo.name);
  const tracker = trackers.find((issue) => issue.title === title);

  // Reminders strike through the requests answered since, and are hidden as outdated once none of their requests waits
  const cleanup: Action[] = [];
  if (tracker) {
    const { repository } = await octokit.graphql<{
      repository: { issue: { comments: { nodes: { id: string; body: string; isMinimized: boolean }[] } } };
    }>(
      `query ($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100) { nodes { id body isMinimized } } } } }`,
      { ...target, number: tracker.number },
    );
    const waiting = new Set(items.map((item) => item.number));
    for (const comment of repository.issue.comments.nodes) {
      if (comment.isMinimized || !comment.body.includes(REMINDER)) {
        continue;
      }
      const { body, outdated } = strikeAnswered(comment.body, waiting);
      if (body === comment.body && !outdated) {
        continue;
      }
      cleanup.push({
        description: `${outdated ? "hide" : "strike through answered requests in"} reminder on response tracker ${issueLink(tracker.number)}`,
        run: async () => {
          if (body !== comment.body) {
            await octokit.graphql(
              "mutation ($id: ID!, $body: String!) { updateIssueComment(input: { id: $id, body: $body }) { clientMutationId } }",
              { id: comment.id, body },
            );
          }
          if (outdated) {
            await octokit.graphql(
              "mutation ($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: OUTDATED }) { clientMutationId } }",
              { id: comment.id },
            );
          }
        },
      });
    }
  }

  if (items.length === 0) {
    if (!tracker) {
      return [];
    }
    return [
      ...cleanup,
      {
        description: `close response tracker ${issueLink(tracker.number)}`,
        run: () => octokit.rest.issues.update({ ...target, issue_number: tracker.number, state: "closed" }),
      },
    ];
  }

  // The last notified status of each request and the date of the last reminder live in the issue body, so no state is kept outside GitHub
  // A tracker without a reminder date counts its opening as the last reminder
  const notified: Record<string, Status> = JSON.parse(tracker?.body?.match(/<!-- state: (.*) -->/)?.[1] ?? "{}");
  const today = new Date().toISOString().slice(0, 10);
  const lastReminder =
    tracker?.body?.match(/<!-- reminded: (\S+) -->/)?.[1] ?? tracker?.created_at.slice(0, 10) ?? today;

  // Requests with a new status are notified at once, and all overdue requests again once the reminder interval has passed
  const news = tracker ? items.filter((item) => notified[item.number] !== item.status) : [];
  const overdue = items.filter((item) => item.status === "overdue");
  const remind = overdue.length > 0 && reminderDue(lastReminder, today, config.overdueReminderDays);
  const notify = remind ? [...new Set([...news, ...overdue])] : news;

  const state = Object.fromEntries(items.map((item) => [item.number, item.status]));
  const body = [
    `External issues and pull requests in [${ORG}/${repo.name}](https://github.com/${ORG}/${repo.name}) without a first response from a member.`,
    `The repository is ${repo.tier} and aims for a first response within ${repo.responseDays} working days.`,
    "",
    `Maintainers: ${mentions(repo.maintainers)}`,
    "",
    "| Request | Opened | Status |",
    "| --- | --- | --- |",
    ...items.map(
      (item) =>
        `| [#${item.number} ${item.title.replaceAll("|", "\\|")}](${item.url}) | ${item.opened} | ${item.status} |`,
    ),
    "",
    `<!-- state: ${JSON.stringify(state)} -->`,
    `<!-- reminded: ${!tracker || notify.length > 0 ? today : lastReminder} -->`,
  ].join("\n");

  // The maintainers are assigned, and following them keeps the assignees current when the maintainers change
  const assignees = await assigneesOf(repo.maintainers);
  if (!tracker) {
    return [
      {
        description: `open response tracker, requests waiting: ${items.length}`,
        run: () => octokit.rest.issues.create({ ...target, title, body, labels: [RESPONSE_LABEL], assignees }),
      },
    ];
  }
  const assigned = (tracker.assignees ?? []).map((assignee) => assignee.login).sort();
  if (tracker.body === body && assigned.join() === assignees.join()) {
    return cleanup;
  }

  // Editing an issue body notifies nobody, so the requests to notify get a comment
  return [
    ...cleanup,
    {
      description: `update response tracker ${issueLink(tracker.number)}, requests to notify: ${notify.length}`,
      run: async () => {
        await octokit.rest.issues.update({ ...target, issue_number: tracker.number, body, assignees });
        if (notify.length > 0) {
          await octokit.rest.issues.createComment({
            ...target,
            issue_number: tracker.number,
            body: [
              `${mentions(repo.maintainers)} ${REMINDER}`,
              ...notify.map((item) => `- [#${item.number}](${item.url}) is ${item.status}`),
            ].join("\n"),
          });
        }
      },
    },
  ];
}
