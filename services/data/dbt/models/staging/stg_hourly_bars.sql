{{
    config(
        materialized='incremental',
        incremental_strategy='merge',
        unique_key=['id'],
        on_schema_change='append_new_columns',
        partition_by={
            'field': 'ts',
            'data_type': 'timestamp',
            'granularity': 'day'
        },
        cluster_by=['symbol', 'feed'],
        tags=[
            'source.alpaca',
            'freq.hourly',
            'level.staging',
            'engine.bigquery',
        ],
    )
}}

with bar as (
    select
        cast(id as string) as bar_id,
        cast(symbol as string) as symbol,
        cast(feed as string) as feed,
        cast(timeframe as string) as timeframe,
        cast(ts as timestamp) as ts,
        cast(`open` as float64) as `open`,
        cast(high as float64) as high,
        cast(low as float64) as low,
        cast(close as float64) as close,
        cast(volume as float64) as volume,
        cast(trade_count as int64) as trade_count,
        cast(vwap as float64) as vwap
    from {{ source('external', 'ext_bar') }}
    where timeframe = '1Hour'
)

select
    '{{ invocation_id }}' as invocation_id,
    {{
        dbt_utils.generate_surrogate_key([
            'symbol',
            'feed',
            'timeframe',
            'ts'
        ])
    }} as id,
    bar_id,
    symbol,
    feed,
    timeframe,
    ts,
    `open`,
    high,
    low,
    close,
    volume,
    trade_count,
    vwap
from bar
{% if is_incremental() %}
    where ts > (
        select coalesce(max(prev.ts), timestamp('2016-01-01'))
        from {{ this }} as prev
        where
            prev.symbol = bar.symbol
            and prev.feed = bar.feed
            and prev.timeframe = bar.timeframe
    )
{% endif %}
