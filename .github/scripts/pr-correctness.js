'use strict';

const MARKER = '<!-- pr-correctness-check -->';
const MAX_REFS_TO_CHECK = 10;

// https://github.com/{org}/{repo}/issues/{number}
const TASK_LINK_REGEX = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+(?![\w-])/i;
// "#123" and "owner/repo#123"; not "abc#123", "foo/#123", "#123abc", "#12.5".
// A trailing "." is allowed ("See #123.").
const ISSUE_REF_RE = /(?<![\w.\/-])(?:([\w.-]+\/[\w.-]+))?#(\d+)(?![\w\/-]|\.\w)/g;
// skips emails and @org/team
const MENTION_RE = /(?<![\w\/@`])@([a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38})(?![\w\/@-])/gi;

const stripCode = (s) => (s || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '');

const stripComments = (s) => (s || '').replace(/<!--[\s\S]*?-->/g, '');

const refKey = (r) => `${r.owner}/${r.repo}#${r.number}`.toLowerCase();

function findIssueUrl(text) {
    return stripCode(text).match(TASK_LINK_REGEX)?.[0] ?? null;
}

function extractIssueRefs(texts, { owner, repo }) {
    const refs = new Map();
    for (const text of [].concat(texts)) {
        for (const m of stripCode(text).matchAll(ISSUE_REF_RE)) {
            const [, repoPath, num] = m;
            const [refOwner, refRepo] = repoPath ? repoPath.split('/') : [owner, repo];
            const ref = { owner: refOwner, repo: refRepo, number: Number(num) };
            refs.set(refKey(ref), ref);
        }
    }
    return [...refs.values()];
}

function extractMentions(text) {
    return [...new Set([...stripCode(text).matchAll(MENTION_RE)].map(m => m[1].toLowerCase()))];
}

// requested reviewers + people who already submitted a review (GitHub drops them from requested_reviewers)
function collectReviewers({ author, requested, reviews }) {
    const set = new Set(requested);
    for (const r of reviews) {
        if (!r.user || r.user.type === 'Bot' || r.state === 'PENDING') continue;
        const login = r.user.login.toLowerCase();
        if (login !== author) set.add(login);
    }
    return [...set];
}

function evaluateReviewers({ author, reviewers, body }) {
    const mentioned = extractMentions(body);
    const extraEngineers = mentioned.filter(u => !reviewers.includes(u) && u !== author);
    return { mentioned, extraEngineers, enough: extraEngineers.length + reviewers.length >= 2 };
}

function buildProblems({ hasTask, reviewerCount, enoughReviewers }) {
    const problems = [];
    if (!hasTask) {
        problems.push(
            '**No task found.** Do one of the following: link an issue/task to this PR (Development sidebar or `Closes #123`), ' +
            'put the task number in the PR title (e.g. `#123`), or add a task link to the PR description.'
        );
    }
    if (reviewerCount < 1) {
        problems.push('**No reviewer.** Assign one engineer to this PR via the Reviewers field.');
    }
    if (!enoughReviewers) {
        problems.push(
            '**At least two engineers should be assigned or mentioned for code review.** Mention at least one more engineer (`@username`) in the PR description ' +
            '(in addition to the reviewer).'
        );
    }
    return problems;
}

const buildReviewBody = (problems) =>
    `${MARKER}\n### ❌ PR requirements are not met\n\n` +
    problems.map(p => `- ${p}`).join('\n') +
    '\n\nThis review is dismissed automatically once the PR is fixed.';

// True only if the reference points to a real issue (not a PR, not this PR)
async function isRealIssue({ github, owner, repo, number }, ref) {
    if (refKey(ref) === refKey({ owner, repo, number })) return false;
    try {
        const { data } = await github.rest.issues.get({
            owner: ref.owner, repo: ref.repo, issue_number: ref.number,
        });
        return !data.pull_request;
    } catch (e) {
        if (e.status === 404 || e.status === 410) return false;
        throw e; // rate limit / server errors must not be silently ignored
    }
}

async function hasLinkedIssue({ github, core, owner, repo, number, title, body }) {
    core.startGroup('DEBUG: check linked task');
    try {
        const issueUrl = findIssueUrl(title) ?? findIssueUrl(body);
        core.info(`Full issue URL: ${issueUrl ?? '(none)'}`);
        if (issueUrl) return true;

        const gql = await github.graphql(
            `query($owner:String!, $repo:String!, $number:Int!) {
         repository(owner:$owner, name:$repo) {
           pullRequest(number:$number) {
             closingIssuesReferences(first: 1) { totalCount }
           }
         }
       }`,
            { owner, repo, number }
        );
        const linked = gql.repository.pullRequest.closingIssuesReferences.totalCount;
        core.info(`Issues linked via API: ${linked}`);
        if (linked > 0) return true;

        const candidates = extractIssueRefs([title, body], { owner, repo });
        core.info(`Candidate refs: ${JSON.stringify(candidates.map(refKey))}`);
        for (const ref of candidates.slice(0, MAX_REFS_TO_CHECK)) {
            const ok = await isRealIssue({ github, owner, repo, number }, ref);
            core.info(`${refKey(ref)} -> ${ok ? 'valid issue' : 'ignored'}`);
            if (ok) return true;
        }
        return false;
    } finally {
        core.endGroup();
    }
}

async function run({ github, core, context }) {
    const { owner, repo } = context.repo;
    const number = context.payload.pull_request.number;

    // Fresh PR data (the event payload can be stale on re-runs)
    const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: number });
    const title = pr.title || '';
    // Strip HTML comments so PR template hints don't count as links/mentions
    const body = stripComments(pr.body);
    const author = pr.user.login.toLowerCase();

    const reviews = await github.paginate(github.rest.pulls.listReviews, {
        owner, repo, pull_number: number, per_page: 100,
    });

    const requested = (pr.requested_reviewers ?? [])
        .filter(a => a && a.type !== 'Bot')
        .map(a => a.login.toLowerCase());
    const reviewers = collectReviewers({ author, requested, reviews });
    const { mentioned, extraEngineers, enough } = evaluateReviewers({ author, reviewers, body });

    core.startGroup('DEBUG: check reviewers');
    core.info(`Author: ${author}`);
    core.info(`Requested reviewers: ${JSON.stringify(requested)}`);
    core.info(`Reviewers incl. already reviewed: ${JSON.stringify(reviewers)}`);
    core.info(`Mentioned users: ${JSON.stringify(mentioned)}`);
    core.info(`Counted extra engineers: ${JSON.stringify(extraEngineers)}`);
    core.endGroup();

    const hasTask = await hasLinkedIssue({ github, core, owner, repo, number, title, body });
    const problems = buildProblems({
        hasTask, reviewerCount: reviewers.length, enoughReviewers: enough,
    });

    const activeBotReviews = reviews.filter(
        r => r.state === 'CHANGES_REQUESTED' && r.body && r.body.includes(MARKER)
    );
    const dismissAll = async (message) => {
        for (const r of activeBotReviews) {
            await github.rest.pulls.dismissReview({
                owner, repo, pull_number: number, review_id: r.id, message,
            });
        }
    };

    if (problems.length === 0) {
        await dismissAll('PR requirements are now satisfied.');
        core.info('PR is correct.');
        return { problems };
    }

    const reviewBody = buildReviewBody(problems);
    if (!activeBotReviews.some(r => r.body === reviewBody)) {
        await dismissAll('Superseded by an updated check result.');
        await github.rest.pulls.createReview({
            owner, repo, pull_number: number, event: 'REQUEST_CHANGES', body: reviewBody,
        });
    }
    // makes the check red so it can be a required status check
    core.setFailed(problems.join('\n'));
    return { problems };
}

module.exports = {
    run, MARKER, MAX_REFS_TO_CHECK, refKey, stripCode, stripComments, findIssueUrl,
    extractIssueRefs, extractMentions, collectReviewers, evaluateReviewers, buildProblems,
};