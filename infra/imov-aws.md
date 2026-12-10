# Recursos AWS da rota /v2 (armazenamento da parte 2)

**Criado e testado em 2026-12-10** (bucket `imov-raw-data`, política `imov-pulse-v2` na função da EC2; o `pulse` roda com PM2 em `/home/ubuntu/pulse`, e as variáveis `IMOV_*` ficam no `.env`). Abaixo, os comandos e a política para criar o que o `pulse` precisa (desenho em `docs/CONTRATO_V2.md`, seção 9, na raiz do espaço de trabalho). Confira região, nomes e conta antes de rodar. Região: `sa-east-1`.

## 1. Tabelas do DynamoDB

Sob demanda (`PAY_PER_REQUEST`): o volume é pequeno em número de itens e grande em tamanho só no S3.

```
aws dynamodb create-table --region sa-east-1 --table-name imov_trips \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions AttributeName=trip_id,AttributeType=S AttributeName=status,AttributeType=S AttributeName=created_at,AttributeType=N \
  --key-schema AttributeName=trip_id,KeyType=HASH \
  --global-secondary-indexes 'IndexName=statusIndex,KeySchema=[{AttributeName=status,KeyType=HASH},{AttributeName=created_at,KeyType=RANGE}],Projection={ProjectionType=KEYS_ONLY}'

aws dynamodb create-table --region sa-east-1 --table-name imov_trip_batches \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions AttributeName=trip_id,AttributeType=S AttributeName=seq,AttributeType=N \
  --key-schema AttributeName=trip_id,KeyType=HASH AttributeName=seq,KeyType=RANGE

aws dynamodb update-time-to-live --region sa-east-1 --table-name imov_trip_batches \
  --time-to-live-specification Enabled=true,AttributeName=expires_at
```

O TTL só funciona em atributo numérico com epoch em **segundos** (é o que o `pulse` grava) e pode apagar o item até 48 h depois do vencimento.

## 2. Bucket

O corpo vai em `v2/raw/` (`IMOV_RAW_PREFIX`). Pode ser o bucket atual (`trips-raw-data`, que já tem o prefixo `raw/` da v1) ou um novo.

**Cuidado:** `put-bucket-lifecycle-configuration` **substitui todas as regras do bucket**. Se o bucket já tiver regras, leia as atuais (`aws s3api get-bucket-lifecycle-configuration --bucket <bucket>`) e acrescente esta à lista, em vez de enviar só esta.

```json
{
  "Rules": [
    {
      "ID": "imov-v2-raw-30d",
      "Status": "Enabled",
      "Filter": { "Prefix": "v2/raw/" },
      "Expiration": { "Days": 30 },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 2 }
    }
  ]
}
```

```
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

Os 30 dias acompanham `IMOV_RETENTION_DAYS`. É a rede de segurança: o `tripMerger` apaga o payload depois do parquet.

## 3. Política da função do `pulse` (EC2)

Acrescentar à política que a função já tem para a tabela da v1. Troque `<ACCOUNT_ID>` e `<bucket>`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::<bucket>/v2/raw/*"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem"],
      "Resource": [
        "arn:aws:dynamodb:sa-east-1:<ACCOUNT_ID>:table/imov_trips",
        "arn:aws:dynamodb:sa-east-1:<ACCOUNT_ID>:table/imov_trip_batches"
      ]
    }
  ]
}
```

O `pulse` só grava e lê pela chave; não consulta o índice. O `tripMerger` (parte 3) vai precisar, além disso, de `dynamodb:Query` (incluindo `.../index/statusIndex`), `dynamodb:GetItem` (o índice só devolve as chaves), `s3:GetObject` e `s3:DeleteObject` em `v2/raw/*`, e `dynamodb:UpdateItem` em `imov_trips`.

## 4. Variáveis de ambiente do `pulse`

```
SVX_MASTER_KEY=<mínimo 32 caracteres; segredo>
IMOV_RAW_BUCKET=<bucket>
IMOV_TRIPS_TABLE=imov_trips
IMOV_BATCHES_TABLE=imov_trip_batches
IMOV_RETENTION_DAYS=30        # opcional
IMOV_RAW_PREFIX=v2/raw        # opcional
```

As três `IMOV_*` obrigatórias vêm juntas: com parte delas o servidor não sobe; sem nenhuma, a rota `/v2/ingest` só autentica e responde 501 (o comportamento do branch `feat/v2-auth`, usado no teste de 105 KB).

## 5. Depois de criar, antes de ligar o firmware

1. Subir o `pulse` com as variáveis e mandar uma mensagem assinada de teste (o `pulse/src/v2ingest.test.ts` mostra a forma). Esperado: 200, um objeto em `v2/raw/trip_id=…/` e um item em cada tabela.
2. Repetir a mesma mensagem: 200 com `"duplicate": true`, sem objeto novo.
3. Mudar um byte dos dados e reenviar com a mesma chave: 409.
4. Conferir os WRU consumidos por lote no CloudWatch e comparar com a estimativa da seção 9.1 do contrato.
