with hours as (
    select hr
    from unnest(generate_timestamp_array(
        timestamp_trunc(timestamp_sub(current_timestamp(), interval 7 day), hour),
        timestamp_trunc(current_timestamp(), hour),
        interval 1 hour
    )) as hr
),

counts as (
    select
        timestamp_trunc(ts, hour) as hr,
        count(*) as bars
    from ext_bar
    where
        timeframe = '1Hour'
        and ts >= timestamp_trunc(timestamp_sub(current_timestamp(), interval 7 day), hour)
    group by hr
),

errs as (
    select
        timestamp_trunc(started_at, hour) as hr,
        count(*) as errors
    from ext_run
    where
        job in ('asset', 'hourly_bar', 'hourly_backfill', 'dbt_build', 'ui_build')
        and status = 'error'
        and started_at >= timestamp_trunc(timestamp_sub(current_timestamp(), interval 7 day), hour)
    group by hr
)

select
    format_timestamp('%m-%d %H:00', hours.hr) as label,
    coalesce(counts.bars, 0) as bars,
    coalesce(errs.errors, 0) as errors
from hours
left join counts on hours.hr = counts.hr
left join errs on hours.hr = errs.hr
order by hours.hr asc
