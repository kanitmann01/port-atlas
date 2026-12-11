---
repository: agent-desk
path: MVP.md
commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
lines: 16-25
---
## The eight steps

1. **Fresh desk** (2 minutes). Launch on an empty data folder. The dashboard shows the Get started strip with three steps (AI, workbook, Connect Outlook), the sample offer, and nothing reading "connected". No console errors.
2. **Sample data** (1 minute). Click "Try it with sample data". Four labelled suggestion cards land in the Inbox, every origin line starts "Sample data:", and the sample workbook and calendar land in the sample folder.
3. **Add the AI** (2 minutes). Settings, key form first. Save the key and model. The strip marks the step done and Settings agrees. The mock endpoint stands in for automation.
4. **Connect the workbook** (2 minutes). The strip's workbook step: pick the sample workbook through the file dialog, upload it, or type its path; a dialog that cannot open offers the upload and the path. The Sales card says "First snapshot taken."
5. **See the 24-hour delta** (1 minute). Append one row to the sample workbook, press Retest on the Sales card, and the added row appears as the last-24-hour delta.
6. **Today's commitment** (1 minute). The Digest lists today's item from the sample calendar, with its time and room.
7. **Ask one question** (2 minutes). Ask one question about the pipeline from the bar above the grid. One answer comes back; sources show when the endpoint provides them.
8. **Dismiss and close the loop** (2 minutes). Dismiss one sample suggestion card in the Inbox. It leaves the list and stays dismissed after a restart. The Activity trail shows the decision, and the dashboard says what the desk learned.
