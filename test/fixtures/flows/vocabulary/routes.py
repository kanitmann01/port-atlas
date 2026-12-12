---
repository: agent-desk
path: src/nexuusbot/server/routes.py
commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
lines: 150-152
---
    Route("GET", "/", "_send_index_or_dashboard"),
    Route("GET", "/health", "_send_health"),
    Route("GET", "/widgets/sales-24h", "_send_sales_status"),
