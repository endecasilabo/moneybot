with days as (
    select d
    from unnest(generate_date_array(date_sub(current_date(), interval 7 day), current_date())) as d
),

counts as (
    select
        date(ts) as d,
        count(*) as bars
    from ext_bar
    where
        timeframe = '1Day'
        and ts >= timestamp(date_sub(current_date(), interval 7 day))
    group by d
),

errs as (
    select
        date(started_at) as d,
        count(*) as errors
    from ext_run
    where
        job in ('daily_bar', 'daily_backfill', 'dbt_build', 'ui_build')
        and status = 'error'
        and started_at >= timestamp(date_sub(current_date(), interval 7 day))
    group by d
)

select
    format_date('%m-%d', days.d) as label,
    coalesce(counts.bars, 0) as bars,
    coalesce(errs.errors, 0) as errors
from days
left join counts on days.d = counts.d
left join errs on days.d = errs.d
order by days.d asc
