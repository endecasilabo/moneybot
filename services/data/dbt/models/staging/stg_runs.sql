{{
    config(
        materialized='incremental',
        incremental_strategy='merge',
        unique_key=['id'],
        on_schema_change='append_new_columns',
        partition_by={
            'field': 'started_at',
            'data_type': 'timestamp',
            'granularity': 'day'
        },
        cluster_by=['job', 'status'],
        tags=[
            'source.gcp',
            'freq.hourly',
            'level.staging',
            'engine.bigquery',
        ],
    )
}}

with run as (
    select
        cast(id as string) as id,
        cast(job as string) as job,
        cast(status as string) as status,
        cast(detail as string) as detail,
        cast(started_at as timestamp) as started_at,
        cast(finished_at as timestamp) as finished_at,
        safe_cast(regexp_extract(detail, r'bars=(\d+)') as int64) as bars_ingested,
        timestamp_diff(
            cast(finished_at as timestamp), cast(started_at as timestamp), second
        ) as duration_seconds
    from {{ source('external', 'ext_run') }}
)

select
    id,
    job,
    status,
    detail,
    started_at,
    finished_at,
    bars_ingested,
    duration_seconds,
    '{{ invocation_id }}' as invocation_id
from run
{% if is_incremental() %}
    where started_at >= (
        select coalesce(max(prev.started_at), timestamp('2016-01-01'))
        from {{ this }} as prev
    )
{% endif %}
