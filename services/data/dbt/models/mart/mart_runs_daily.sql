{{ config(
    materialized='table', 
    tags=[
        'source.gcp',
        'freq.daily',
        'level.mart',
        'engine.duckdb',
    ],
) }}

select
    label,
    bars,
    errors
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/runs_daily.parquet')
