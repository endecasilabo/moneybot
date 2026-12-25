with hours as (
    select hr
    from unnest(generate_timestamp_array(
        timestamp(date_sub(current_date(), interval 7 day)),
        timestamp_trunc(current_timestamp(), hour),
        interval 1 hour
    )) as hr
),

costs as (
    select
        timestamp_trunc(creation_time, hour) as hr,
        round(coalesce(sum(total_bytes_billed), 0) / pow(1024, 4) * 6.25, 6) as usd
    -- Upper case is required: BigQuery does not find information_schema.jobs.
    from `region-us`.INFORMATION_SCHEMA.JOBS  -- noqa: CP02
    where
        creation_time >= timestamp(date_sub(current_date(), interval 7 day))
        and job_type = 'QUERY'
    group by hr
)

select
    0 as errors,
    format_timestamp('%m-%d %H:00', hours.hr) as label,
    coalesce(costs.usd, 0) as bars
from hours
left join costs on hours.hr = costs.hr
order by hours.hr asc
