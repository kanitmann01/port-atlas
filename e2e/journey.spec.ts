import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { publishChecklist } from '../src/core/checklist/publish.ts'
import { previewIssueCreations } from '../src/tracker/preview.ts'
import {
  AGENT_ID,
  EXCEPTION_DIFFERENCE,
  expect,
  git,
  ITEM_ID,
  PROOF_EVIDENCE,
  snapshotTree,
  TICKET_NUMBER,
  test,
} from './fixture.ts'

const PORT_FILE = [
  'export function fetchInbox(raw: string): string {',
  '  const title = clean(raw).trim();',
  '  return renderInbox(title);',
  '}',
  '',
].join('\n')

/**
 * The spec #62 loop in a real browser (ticket #28), at the project viewport
 * (900x600, 1280x800 or 1600x1000): build from pinned throwaway repos,
 * select the Tier 0 capability, seed its item, draft criteria, disposition
 * the advisor note, owner-approve, queue with a previewed job sheet, land
 * the stub port only in the throwaway target, record the stub agent return
 * through the real API, owner-approve the exception and leanness breach,
 * confirm done, tick the checklist, preview the deferred ticket link, and
 * publish the checklist into the throwaway target. The fixture fails the
 * test on any console error or failed request (e2e/fixture.ts).
 */
test('the faithful-transfer loop walks in a real browser', async ({ page, harness }, testInfo) => {
  const rail = page.getByRole('navigation', { name: 'Port Atlas' })
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()

  // Tier 0: open the capability map and drill into the inbox capability.
  await rail.getByRole('button', { name: /^Port map/ }).click()
  await expect(page.getByRole('listbox', { name: 'Port map nodes' })).toBeVisible()
  await expect(page.getByText('1 capability')).toBeVisible()
  const capability = page
    .getByRole('option')
    .filter({ hasText: 'inbox' })
    .getByRole('button', { name: 'inbox' })
    .first()
  await capability.click()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Inside this node' })).toBeVisible()
  await page.getByRole('button', { name: /Back/ }).click()
  await expect(page.getByRole('listbox', { name: 'Port map nodes' })).toBeVisible()

  // Tier 0 selection seeds the port item from the capability.
  await rail.getByRole('button', { name: /^Items/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Items' })).toBeVisible()
  await page.getByRole('button', { name: 'Create items from Tier 0 capabilities' }).click()
  await expect(page.getByText(/Created 1 port item from Tier 0 capabilities/)).toBeVisible()
  const row = page.locator(`[data-grid-row="${ITEM_ID}"]`)
  await expect(row).toBeVisible()

  // Criteria gate on the proof detail: draft, advisor note, approval.
  await row.getByRole('button', { name: `Open proof detail for ${ITEM_ID}` }).click()
  await expect(
    page.getByRole('heading', { level: 1, name: new RegExp(`Proof record for ${ITEM_ID}`) }),
  ).toBeVisible()
  if ((await page.getByLabel('Criterion 1 id').count()) === 0) {
    await page.getByRole('button', { name: 'Add a criterion' }).click()
  }
  await page.getByLabel('Criterion 1 id').fill('inbox-fetch-behaviour')
  await page.getByLabel('Criterion 1 tier').selectOption('tier2')
  await page
    .getByLabel('Criterion 1 current behaviour')
    .fill('fetch_inbox cleans the raw input and hands the cleaned title to render_inbox')
  await page
    .getByLabel('Criterion 1 expected behaviour')
    .fill('fetchInbox cleans the raw input and hands the cleaned title to renderInbox')
  await page
    .getByLabel('Criterion 1 evidence, one pointer per line')
    .fill('agent-desk:Capability/inbox')
  await page.getByRole('button', { name: 'Save criteria draft' }).click()
  await expect(page.getByRole('button', { name: 'Approve criteria revision 1' })).toBeVisible()

  await page.getByLabel('Advisor note id').fill('advisor-note-1')
  await page.getByLabel('Advisor note text').fill('Watch the render neighbours: cleaning ripples')
  await page.getByLabel('Advisor note evidence, one pointer per line').fill('agent-desk:src/app.py')
  await page.getByRole('button', { name: 'Attach advisor note' }).click()
  await expect(
    page.getByRole('button', { name: 'Waive advisor note advisor-note-1' }),
  ).toBeVisible()

  await page.getByLabel('New check id for advisor note advisor-note-1').fill('advisor-clean-check')
  await page.getByLabel('New check tier for advisor note advisor-note-1').selectOption('tier3')
  await page
    .getByLabel('New check current behaviour for advisor note advisor-note-1')
    .fill('render_inbox shows only the cleaned title, never the raw input')
  await page
    .getByLabel('New check expected behaviour for advisor note advisor-note-1')
    .fill('renderInbox shows only the cleaned title, never the raw input')
  await page
    .getByLabel('New check evidence for advisor note advisor-note-1, one pointer per line')
    .fill('agent-desk:src/app.py')
  await page.getByRole('button', { name: 'Convert advisor note advisor-note-1' }).click()
  await expect(page.getByText(/Converted to criterion advisor-clean-check/)).toBeVisible()

  await page.getByRole('button', { name: 'Approve criteria revision 3' }).click()
  await expect(page.getByText(/Approved by owner/)).toBeVisible()

  // Queue: preview the job sheet in dependency order, then assign the stub.
  await rail.getByRole('button', { name: /^Items/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Items' })).toBeVisible()
  await expect(page.locator(`[data-grid-row="${ITEM_ID}"]`)).toBeVisible()
  const enqueue = page.getByRole('button', { name: `Enqueue ${ITEM_ID}` })
  await enqueue.scrollIntoViewIfNeeded()
  await enqueue.click()
  await expect(page.getByText(new RegExp(`Enqueued ${ITEM_ID}`))).toBeVisible()
  await page.getByLabel('Agent id').fill(AGENT_ID)
  await page.getByLabel('Target path (optional)').fill(harness.seam.target)
  await page.getByLabel('Concurrency limit (optional)').fill('1')
  await page.getByRole('button', { name: 'Preview hand-off' }).click()
  const preview = page.getByLabel(`Previewed hand-off for ${ITEM_ID}`)
  await expect(preview).toBeVisible()
  await expect(preview.getByText(/inbox-fetch-behaviour/)).toBeVisible()
  await expect(preview.getByText(/advisor-clean-check/)).toBeVisible()
  await expect(preview.getByText(/Dependency order/)).toBeVisible()
  await page.getByRole('button', { name: `Assign ${ITEM_ID}` }).click()
  await expect(page.getByText(new RegExp(`Assigned ${ITEM_ID} to ${AGENT_ID}`))).toBeVisible()

  // The stub port lands only in the throwaway target; the source is clean.
  const portPath = join(harness.seam.target, 'src', 'inbox.ts')
  mkdirSync(dirname(portPath), { recursive: true })
  writeFileSync(portPath, PORT_FILE)
  expect(git(harness.seam.source, 'status', '--porcelain')).toBe('')
  expect(snapshotTree(harness.seam.source)).toEqual(harness.sourceBefore)
  expect(git(harness.seam.target, 'status', '--porcelain')).toBe('?? src/inbox.ts')

  // The stub agent returns behaviour and tier proof through the real API.
  const origin = new URL(harness.url).origin
  const returned = await page.request.post(`${origin}/api/board/${ITEM_ID}/return`, {
    headers: { origin },
    data: {
      by: AGENT_ID,
      expectedCriteriaRevision: 3,
      proof: {
        behaviourChecks: [
          {
            kind: 'unit',
            name: 'fetchInbox cleans the raw input',
            result: 'passed',
            evidence: PROOF_EVIDENCE,
          },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Capability/inbox',
            targetPointer: 'nexuus-bot:Capability/inbox',
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Screen/inbox',
            targetPointer: 'nexuus-bot:Screen/desk',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Symbol/fetch_inbox',
            targetPointer: 'nexuus-bot:Symbol/fetchInbox',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:DataPoint/title',
            targetPointer: 'nexuus-bot:DataPoint/title',
          },
        ],
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'fetch_inbox hands the cleaned title to render_inbox untrimmed',
            targetDifference: EXCEPTION_DIFFERENCE,
            reason: 'the stub port trims the saved title, recorded for the owner to judge',
          },
        ],
        leanness: {
          singleUseHelpers: ['inbox-title-helper'],
          productionLoc: 4,
          testLoc: 6,
        },
      },
    },
  })
  expect(returned.ok(), `agent return failed: ${returned.status()} ${await returned.text()}`).toBe(
    true,
  )

  // Owner gates on the proof detail: exception, leanness, then done.
  await rail.getByRole('button', { name: /^Items/ }).click()
  await expect(page.locator(`[data-grid-row="${ITEM_ID}"]`)).toBeVisible()
  await page
    .locator(`[data-grid-row="${ITEM_ID}"]`)
    .getByRole('button', { name: `Open proof detail for ${ITEM_ID}` })
    .click()
  await expect(page.getByText('fetchInbox cleans the raw input', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Tier conformance' })).toBeVisible()
  await expect(page.getByText('Outcome: matched').first()).toBeVisible()
  await page.getByRole('button', { name: `Approve exception ${EXCEPTION_DIFFERENCE}` }).click()
  await expect(page.getByText(/Approved by owner\. The recorded approval stands/)).toBeVisible()
  await page.getByRole('button', { name: 'Approve leanness breach', exact: true }).click()
  await expect(
    page.getByText('Leanness breach approved by owner for helpers inbox-title-helper.'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Confirm done', exact: true }).click()
  await expect(page.getByText(/Confirmed done by owner/)).toBeVisible()
  const shot = await page.screenshot()
  await testInfo.attach('journey-done', { body: shot, contentType: 'image/png' })

  // Checklist entry linked to the item, ticked on the recorded proof.
  await rail.getByRole('button', { name: /^Checklist/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Checklist' })).toBeVisible()
  await page.getByLabel('New entry title').fill('Inbox capability ported faithfully')
  await page.getByLabel('Item id (optional)').fill(ITEM_ID)
  await page.getByRole('button', { name: 'Add an entry' }).click()
  const entry = page.getByRole('article', { name: /Inbox capability ported faithfully/ })
  await expect(entry).toBeVisible()
  await page.getByLabel('Agent identity').fill(AGENT_ID)
  await page.getByLabel('Proof reference').fill(PROOF_EVIDENCE)
  await page.getByRole('button', { name: /^Tick entry/ }).click()
  await expect(
    page.getByText(new RegExp(`Proof: ${PROOF_EVIDENCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)),
  ).toBeVisible()

  // Ticket creation and linking stay in preview mode only (deferred).
  await rail.getByRole('button', { name: /^Tickets/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Tickets' })).toBeVisible()
  await expect(
    page.getByRole('complementary', { name: `Ticket ${TICKET_NUMBER} detail` }),
  ).toBeVisible()
  await page.getByLabel('Link item id').fill(ITEM_ID)
  await page.getByRole('button', { name: 'Preview link dry run' }).click()
  await expect(page.getByText(/Would-run gh \(not executed\)/)).toBeVisible()
  await expect(page.getByText(/linked count 0/)).toBeVisible()
  const creations = previewIssueCreations({
    workspace: harness.workspace,
    itemIds: [ITEM_ID],
  })
  expect(creations.mode).toBe('preview')
  expect(creations.created).toBe(0)
  expect(creations.items[0]?.wouldRunGhArgv[0]).toBe('issue')

  // Publish the checklist into the throwaway target (stub-published file).
  publishChecklist({
    registryDir: harness.workspace.registryDir,
    targetDir: harness.seam.target,
    by: AGENT_ID,
  })
  const published = readFileSync(join(harness.seam.target, 'docs', 'port-checklist.md'), 'utf8')
  expect(published).toContain('Inbox capability ported faithfully')

  // Final state: source untouched, target holds only port plus checklist.
  expect(git(harness.seam.source, 'status', '--porcelain')).toBe('')
  expect(snapshotTree(harness.seam.source)).toEqual(harness.sourceBefore)
  expect(git(harness.seam.target, 'status', '--porcelain', '--untracked-files=all')).toBe(
    '?? docs/port-checklist.md\n?? src/inbox.ts',
  )
  const targetAfter = snapshotTree(harness.seam.target)
  for (const [name, content] of harness.targetBefore) {
    expect(targetAfter.get(name), name).toBe(content)
  }
})
