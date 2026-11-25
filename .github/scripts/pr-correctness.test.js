'use strict';
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const m = require('./pr-correctness.js');

const ctx = { owner: 'acme', repo: 'app' };

// ---------- pure helpers ----------
describe('stripCode', () => {
    test('removes fenced blocks and inline code', () => {
        assert.equal(m.stripCode('a ```x\n#1``` b `#2` c'), 'a  b  c');
    });
});

describe('findIssueUrl', () => {
    const url = 'https://github.com/acme/app/issues/5';
    test('matches issue URL', () => assert.equal(m.findIssueUrl(`see ${url} of task`), url));
    test('matches URL with fragment', () => assert.equal(m.findIssueUrl(`${url}#issuecomment-1`), url));
    test('rejects pull URL', () => assert.equal(m.findIssueUrl('https://github.com/acme/app/pull/5'), null));
    test('rejects trailing letters', () => assert.equal(m.findIssueUrl(`${url}abc`), null));
    test('ignores URL inside code', () => assert.equal(m.findIssueUrl(`\`${url}\``), null));
});

describe('extractIssueRefs', () => {
    test('accepts valid forms and rejects look-alikes', () => {
        const text = '#12 and acme/app#13. See #14. (#15) abc#16 foo/#17 #18abc #19.5';
        assert.deepEqual(
            m.extractIssueRefs([text], ctx).map(m.refKey),
            ['acme/app#12', 'acme/app#13', 'acme/app#14', 'acme/app#15']
        );
    });
    test('supports other repos', () => {
        assert.deepEqual(m.extractIssueRefs(['other/lib#3'], ctx).map(m.refKey), ['other/lib#3']);
    });
    test('dedupes across texts and forms', () => {
        assert.equal(m.extractIssueRefs(['#1', 'acme/app#1 #1'], ctx).length, 1);
    });
    test('ignores code', () => {
        assert.equal(m.extractIssueRefs(['`#1` ```\n#2\n```'], ctx).length, 0);
    });
});

describe('extractMentions', () => {
    test('lowercases, dedupes, handles punctuation', () => {
        assert.deepEqual(m.extractMentions('review @Bob and @carol-d. @bob,@erin'), ['bob', 'carol-d', 'erin']);
    });
    test('skips emails and teams', () => {
        assert.deepEqual(m.extractMentions('user@example.com or @org/team'), []);
    });
    test('skips code', () => {
        assert.deepEqual(m.extractMentions('`@Override` and ```\n@param\n```'), []);
    });
});

describe('collectReviewers', () => {
    const rev = (login, state = 'APPROVED', type = 'User') => ({ user: { login, type }, state });
    test('adds people who already reviewed, excluding bots, author and pending', () => {
        const out = m.collectReviewers({
            author: 'alice',
            requested: ['bob'],
            reviews: [rev('Dave'), rev('github-actions[bot]', 'CHANGES_REQUESTED', 'Bot'), rev('Alice'), rev('Erin', 'PENDING')],
        });
        assert.deepEqual(out.sort(), ['bob', 'dave']);
    });
});

describe('evaluateReviewers', () => {
    test('reviewer + one extra mention is enough', () => {
        const r = m.evaluateReviewers({ author: 'alice', reviewers: ['bob'], body: '@carol' });
        assert.equal(r.enough, true);
        assert.deepEqual(r.extraEngineers, ['carol']);
    });
    test('reviewer + two extra mention is enough', () => {
        const r = m.evaluateReviewers({ author: 'alice', reviewers: ['bob'], body: '@carol @john' });
        assert.equal(r.enough, true);
        assert.deepEqual(r.extraEngineers, ['carol', 'john']);
    });
    test('mentioning the reviewer does not count', () => {
        assert.equal(m.evaluateReviewers({ author: 'alice', reviewers: ['bob'], body: '@bob' }).enough, false);
    });
    test('mentioning the author does not count', () => {
        assert.equal(m.evaluateReviewers({ author: 'alice', reviewers: ['bob'], body: '@Alice' }).enough, false);
    });
    test('two reviewers are enough without mentions', () => {
        assert.equal(m.evaluateReviewers({ author: 'alice', reviewers: ['bob', 'dave'], body: '' }).enough, true);
    });
});

describe('buildProblems', () => {
    test('no problems', () => {
        assert.deepEqual(m.buildProblems({ hasTask: true, reviewerCount: 1, enoughReviewers: true }), []);
    });
    test('all problems', () => {
        assert.equal(m.buildProblems({ hasTask: false, reviewerCount: 0, enoughReviewers: false }).length, 3);
    });
});

// run() with mocked GitHub
function makeEnv({ pr = {}, closingCount = 0, issues = { 'acme/app#101': {} }, reviews = [] } = {}) {
    const calls = { issuesGet: [], createReview: [], dismissReview: [], failed: [] };
    const prData = {
        number: 7,
        title: 'Fix login (#101)',
        body: 'cc @carol',
        user: { login: 'Alice', type: 'User' },
        requested_reviewers: [{ login: 'Bob', type: 'User' }],
        ...pr,
    };
    const core = { startGroup() {}, endGroup() {}, info() {}, setFailed: (msg) => calls.failed.push(msg) };
    const github = {
        graphql: async () => ({
            repository: { pullRequest: { closingIssuesReferences: { totalCount: closingCount } } },
        }),
        paginate: async () => reviews,
        rest: {
            pulls: {
                get: async () => ({ data: prData }),
                listReviews: () => {},
                createReview: async (p) => { calls.createReview.push(p); },
                dismissReview: async (p) => { calls.dismissReview.push(p); },
            },
            issues: {
                get: async ({ owner, repo, issue_number }) => {
                    calls.issuesGet.push(`${owner}/${repo}#${issue_number}`);
                    const v = issues[`${owner}/${repo}#${issue_number}`.toLowerCase()];
                    if (!v) throw Object.assign(new Error('Not Found'), { status: 404 });
                    if (v.error) throw Object.assign(new Error('API error'), { status: v.error });
                    return { data: v };
                },
            },
        },
    };
    const context = { repo: { owner: 'acme', repo: 'app' }, payload: { pull_request: { number: 7 } } };
    return { github, core, context, calls };
}

const botReview = (id, body, state = 'CHANGES_REQUESTED') =>
    ({ id, state, body, user: { login: 'github-actions[bot]', type: 'Bot' } });

describe('run: happy path', () => {
    test('valid PR produces no problems and no review', async () => {
        const env = makeEnv();
        const { problems } = await m.run(env);
        assert.deepEqual(problems, []);
        assert.equal(env.calls.createReview.length, 0);
        assert.equal(env.calls.failed.length, 0);
    });
});

describe('run: task detection', () => {
    test('#N pointing to a PR is rejected', async () => {
        const env = makeEnv({ issues: { 'acme/app#101': { pull_request: {} } } });
        const { problems } = await m.run(env);
        assert.ok(problems.some(p => p.includes('No task')));
    });
    test('#N pointing to this PR is rejected without an API call', async () => {
        const env = makeEnv({ pr: { title: 'Fix #7' } });
        const { problems } = await m.run(env);
        assert.ok(problems.some(p => p.includes('No task')));
        assert.equal(env.calls.issuesGet.length, 0);
    });
    test('non-existent issue (404) is rejected', async () => {
        const env = makeEnv({ issues: {} });
        assert.ok((await m.run(env)).problems.some(p => p.includes('No task')));
    });
    test('410 is treated as not an issue', async () => {
        const env = makeEnv({ issues: { 'acme/app#101': { error: 410 } } });
        assert.ok((await m.run(env)).problems.some(p => p.includes('No task')));
    });
    test('403 / rate limit is not swallowed', async () => {
        const env = makeEnv({ issues: { 'acme/app#101': { error: 403 } } });
        await assert.rejects(() => m.run(env), { status: 403 });
    });
    test('full URL in body passes without API lookups', async () => {
        const env = makeEnv({
            pr: { title: 'No number', body: 'Task: https://github.com/acme/app/issues/5 @carol' },
            issues: {},
        });
        assert.deepEqual((await m.run(env)).problems, []);
        assert.equal(env.calls.issuesGet.length, 0);
    });
    test('full URL in title passes', async () => {
        const env = makeEnv({ pr: { title: 'https://github.com/acme/app/issues/5 fix' }, issues: {} });
        assert.deepEqual((await m.run(env)).problems, []);
    });
    test('issue linked via closingIssuesReferences passes', async () => {
        const env = makeEnv({ pr: { title: 'No number' }, closingCount: 1, issues: {} });
        assert.deepEqual((await m.run(env)).problems, []);
        assert.equal(env.calls.issuesGet.length, 0);
    });
    test('trailing period after #N works', async () => {
        const env = makeEnv({ pr: { title: 'Fix', body: 'See #101. @carol' } });
        assert.deepEqual((await m.run(env)).problems, []);
    });
    test('links inside HTML comments (PR template) are ignored', async () => {
        const env = makeEnv({
            pr: { title: 'No number', body: '<!-- https://github.com/acme/app/issues/1 @carol -->' },
            issues: {},
        });
        const { problems } = await m.run(env);
        assert.ok(problems.some(p => p.includes('No task')));
        assert.ok(problems.some(p => p.includes('At least two engineers')));
    });
    test('number of lookups is capped', async () => {
        const body = Array.from({ length: 30 }, (_, i) => `#${200 + i}`).join(' ');
        const env = makeEnv({ pr: { title: 'no ref', body }, issues: {} });
        await m.run(env);
        assert.equal(env.calls.issuesGet.length, m.MAX_REFS_TO_CHECK);
    });
});

describe('run: reviewers', () => {
    test('no requested reviewer -> "No reviewer"', async () => {
        const env = makeEnv({ pr: { requested_reviewers: [], body: '@carol @dave' } });
        const { problems } = await m.run(env);
        assert.ok(problems.some(p => p.includes('No reviewer')));
    });
    test('undefined requested_reviewers does not crash', async () => {
        const env = makeEnv({ pr: { requested_reviewers: undefined } });
        await assert.doesNotReject(() => m.run(env));
    });
    test('bot reviewers are ignored', async () => {
        const env = makeEnv({ pr: { requested_reviewers: [{ login: 'copilot', type: 'Bot' }] } });
        assert.ok((await m.run(env)).problems.some(p => p.includes('No reviewer')));
    });
    test('reviewer who already submitted a review still counts', async () => {
        const env = makeEnv({
            pr: { requested_reviewers: [] },
            reviews: [{ id: 1, state: 'APPROVED', body: '', user: { login: 'Bob', type: 'User' } }],
        });
        assert.deepEqual((await m.run(env)).problems, []);
    });
    test('only author mentioned -> not enough engineers', async () => {
        const env = makeEnv({ pr: { body: '@alice' } });
        assert.ok((await m.run(env)).problems.some(p => p.includes('At least two engineers')));
    });
    test('mention inside code is not counted', async () => {
        const env = makeEnv({ pr: { body: 'uses `@Override`' } });
        assert.ok((await m.run(env)).problems.some(p => p.includes('At least two engineers')));
    });
});

describe('run: review lifecycle', () => {
    test('failing PR creates one REQUEST_CHANGES review with marker and fails the check', async () => {
        const env = makeEnv({ pr: { title: 'No number', body: '' }, issues: {} });
        await m.run(env);
        assert.equal(env.calls.createReview.length, 1);
        assert.equal(env.calls.createReview[0].event, 'REQUEST_CHANGES');
        assert.ok(env.calls.createReview[0].body.includes(m.MARKER));
        assert.equal(env.calls.failed.length, 1);
    });

    test('identical existing bot review is not reposted, check still fails', async () => {
        const first = makeEnv({ pr: { title: 'No number', body: '' }, issues: {} });
        await m.run(first);
        const body = first.calls.createReview[0].body;

        const second = makeEnv({ pr: { title: 'No number', body: '' }, issues: {}, reviews: [botReview(9, body)] });
        await m.run(second);
        assert.equal(second.calls.createReview.length, 0);
        assert.equal(second.calls.dismissReview.length, 0);
        assert.equal(second.calls.failed.length, 1);
    });

    test('changed problems: old bot review dismissed, new one created', async () => {
        const env = makeEnv({
            pr: { title: 'No number', body: '' }, issues: {},
            reviews: [botReview(9, `${m.MARKER}\nold text`)],
        });
        await m.run(env);
        assert.deepEqual(env.calls.dismissReview.map(d => d.review_id), [9]);
        assert.equal(env.calls.createReview.length, 1);
    });

    test('fixed PR dismisses only active bot reviews', async () => {
        const env = makeEnv({
            reviews: [
                botReview(1, `${m.MARKER}\nold`),
                botReview(2, 'human review without marker'),
                botReview(3, `${m.MARKER}\nalready dismissed`, 'DISMISSED'),
            ],
        });
        await m.run(env);
        assert.deepEqual(env.calls.dismissReview.map(d => d.review_id), [1]);
        assert.equal(env.calls.createReview.length, 0);
        assert.equal(env.calls.failed.length, 0);
    });
});