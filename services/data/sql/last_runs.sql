select
    job,
    cast(max(finished_at) as string) as finished_at
from ext_run
where job in ('hourly_bar', 'daily_bar')
group by job
