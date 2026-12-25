with days as (
    select d
    from unnest(generate_date_array(date_sub(current_date(), interval 7 day), current_date())) as d
),

costs as (
    select
        date(creation_time) as d,
        round(coalesce(sum(total_bytes_billed), 0) / pow(1024, 4) * 6.25, 6) as usd
    -- Upper case is required: BigQuery does not find information_schema.jobs.
    from `region-us`.INFORMATION_SCHEMA.JOBS  -- noqa: CP02
    where
        creation_time >= timestamp(date_sub(current_date(), interval 7 day))
        and job_type = 'QUERY'
    group by d
)

select
    0 as errors,
    format_date('%m-%d', days.d) as label,
    coalesce(costs.usd, 0) as bars
from days
left join costs on days.d = costs.d
order by days.d asc
