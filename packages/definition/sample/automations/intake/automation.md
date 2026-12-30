---
displayName: Daily intake
worker: lead
x-schedule: "Daily at 09:00"
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 9 * * *"
---
Route incoming requests.
