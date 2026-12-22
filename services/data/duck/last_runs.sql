select
    job,
    format_timestamp('%Y-%m-%dT%H:%M:%SZ', max(finished_at)) as finished_at
from ext_run
where
    job in ('hourly_bar', 'daily_bar')
    and status = 'ok'
group by job
