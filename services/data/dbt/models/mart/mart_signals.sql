{{ config(
    materialized='table', 
    tags=[
        'source.alpaca',
        'freq.daily',
        'level.mart',
        'engine.duckdb',
    ],
) }}

-- Simulated SPY buys and sells from src/strategy.py replay(). Not real orders.
select
    symbol,
    time,
    bar_date,
    action,
    price,
    sma_trend,
    sma_trend_prev,
    sma_exit,
    reason
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/signals.parquet')
order by symbol, time
