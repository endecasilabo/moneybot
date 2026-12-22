{{ config(
    materialized='table', 
    tags=[
        'source.alpaca', 
        'freq.hourly',
        'level.mart',
        'engine.duckdb',
    ],
) }}

select
    label,
    bars,
    errors
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/costs_hourly.parquet')
