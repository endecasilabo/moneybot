{{ config(materialized='table') }}

select
    label,
    bars,
    errors
from read_parquet('{{ var("stage_dir", "/tmp/dbt/stage") }}/runs_hourly.parquet')
