{{ config(
    materialized='table', 
    tags=[
        'source.alpaca', 
        'freq.daily',
        'level.mart',
        'engine.duckdb',
    ],
) }}

select
    label,
    bars,
    errors
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/costs_daily.parquet')
