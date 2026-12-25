{{
    config(
        materialized='incremental',
        incremental_strategy='merge',
        unique_key=['timeframe', 'symbol', 'ts'],
        partition_by={
            'field': 'bar_date',
            'data_type': 'date',
            'granularity': 'day',
        },
        cluster_by=['timeframe', 'symbol'],
        tags=[
            'source.alpaca',
            'freq.hourly',
            'freq.daily',
            'level.intermediate',
            'engine.bigquery',
        ],
    )
}}

with
{% if is_incremental() %}
    hourly_cutoff as (
        select
            symbol,
            timestamp_sub(max(ts), interval 1 day) as since
        from {{ this }}
        where timeframe = '1H'
        group by symbol
    ),

    -- Latest week or month start, so in-progress 1W/1M candles re-aggregate.
    daily_cutoff as (
        select
            symbol,
            least(
                date_trunc(max(bar_date), isoweek),
                date_trunc(max(bar_date), month)
            ) as since
        from {{ this }}
        where timeframe = '1D'
        group by symbol
    ),
{% endif %}

hourly as (
    select
        '1H' as timeframe,
        h.symbol,
        date(h.ts) as bar_date,
        h.ts,
        h.`open`,
        h.high,
        h.low,
        h.close,
        h.volume
    from {{ ref('stg_hourly_bars') }} as h
    {% if is_incremental() %}
        -- Cutoff per symbol, so a new symbol brings its whole history.
        left join hourly_cutoff as c on h.symbol = c.symbol
        where c.since is null or h.ts >= c.since
    {% endif %}
),

daily_base as (
    select
        d.symbol,
        d.ts,
        d.`open`,
        d.high,
        d.low,
        d.close,
        d.volume,
        date(d.ts) as bar_date
    from {{ ref('stg_daily_bars') }} as d
    {% if is_incremental() %}
        left join daily_cutoff as c on d.symbol = c.symbol
        where c.since is null or date(d.ts) >= c.since
    {% endif %}
),

daily as (
    select
        '1D' as timeframe,
        symbol,
        bar_date,
        ts,
        `open`,
        high,
        low,
        close,
        volume
    from daily_base
),

weekly_src as (
    select
        symbol,
        bar_date,
        `open`,
        high,
        low,
        close,
        volume,
        date_trunc(bar_date, isoweek) as bucket
    from daily_base
),

weekly as (
    select
        '1W' as timeframe,
        symbol,
        bucket as bar_date,
        cast(bucket as timestamp) as ts,
        array_agg(`open` order by bar_date limit 1)[offset(0)] as `open`,
        max(high) as high,
        min(low) as low,
        array_agg(close order by bar_date desc limit 1)[offset(0)] as close,
        sum(volume) as volume
    from weekly_src
    group by symbol, bucket
),

monthly_src as (
    select
        symbol,
        bar_date,
        `open`,
        high,
        low,
        close,
        volume,
        date_trunc(bar_date, month) as bucket
    from daily_base
),

monthly as (
    select
        '1M' as timeframe,
        symbol,
        bucket as bar_date,
        cast(bucket as timestamp) as ts,
        array_agg(`open` order by bar_date limit 1)[offset(0)] as `open`,
        max(high) as high,
        min(low) as low,
        array_agg(close order by bar_date desc limit 1)[offset(0)] as close,
        sum(volume) as volume
    from monthly_src
    group by symbol, bucket
)

select * from hourly
union all
select * from daily
union all
select * from weekly
union all
select * from monthly
