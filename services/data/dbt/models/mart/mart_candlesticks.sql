{{ config(
    materialized='table', 
    tags=[
        'source.alpaca',
        'freq.hourly',
        'freq.daily',
        'level.mart',
        'engine.duckdb',
    ],
) }}

-- Candlesticks served to the UI chart (1H last 90d; 1D/1W/1M full history).
select
    timeframe,
    symbol,
    time,
    open,
    high,
    low,
    close,
    volume
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/candlesticks.parquet')
order by timeframe, symbol, time
