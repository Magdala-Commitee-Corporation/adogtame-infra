# adogtame-infra

Infraestructura base de Adogtame (I0.3, ADO-13), desplegada con SST v4.

- **CloudFront (`Router`)** con dominio propio por stage. Sirve la aplicación web (`/`), las fotos (`/fotos`) y enruta `/api/<servicio>` a la API HTTP de cada microservicio.
- **WAF** definido pero **desactivado** por costo (`ENABLE_WAF` en `sst.config.ts`). Al activarlo, aplica solo a `prod`: bloquea con 429 las IP que superan 500 peticiones en 5 minutos, más las reglas administradas de AWS (Core, Known Bad Inputs y SQLi).
- **Temas SNS** de eventos de `Auth`, `Dogs` y `Requests`. Sus ARN se publican en SSM (`/adogtame/<stage>/topics/<servicio>-events-arn`) y cada microservicio suscribe su cola.
- El bucket borra a las 24 horas lo que quede bajo `tmp/` (fotos temporales).
- **Bucket de fotos** privado, accesible solo desde CloudFront.
- Publica en SSM el ID de la distribución y el nombre del bucket (`/adogtame/<stage>/...`) para los demás repos.
- **Aurora Serverless v2 (PostgreSQL)**, solo en las etapas de `DATABASE_STAGES` (hoy `dev`). Un cluster con una base por servicio (`auth`, `dogs`), capacidad mínima de 0 ACU y pausa a los 5 minutos sin conexiones: en reposo solo cuesta el almacenamiento y el secreto (USD 0,40). Usa la VPC por defecto de la cuenta con un grupo de seguridad sin reglas de entrada; las funciones entran por la Data API. Publica en SSM `/adogtame/<stage>/db/cluster-id`, `cluster-arn` y `secret-arn`.
- **Correo (SES)**: identidad de dominio `adogtame.vieerr.xyz` con DKIM en Route 53 (`sst.aws.Email`). La identidad es única por cuenta de AWS, por eso la crea la etapa `dev` y las demás solo publican su ARN. Remitente `no-reply@adogtame.vieerr.xyz`. Publica en SSM `/adogtame/<stage>/email/sender` y `/adogtame/<stage>/email/identity-arn`. La cuenta está en el *sandbox* de SES: solo se entrega a direcciones verificadas; mientras tanto, en `dev` el consumidor de correo registra el enlace (`EMAIL_LOG_LINKS=true`).
- **CI/CD de GitHub (`infra/ops.ts`, ADO-9)**: proveedor OIDC `token.actions.githubusercontent.com` (uno por cuenta; lo crea `dev`) y el rol `adogtame-github-deploy-<stage>`. Solo lo pueden asumir los repositorios `Magdala-Commitee-Corporation/adogtame-*` desde las ramas `dev` y `main`. **Permisos:** `AdministratorAccess`; `sst deploy` crea roles, Lambdas, CloudFront y más, y para este proyecto de estudio la restricción real es la política de confianza. Si el proyecto crece, conviene acotarlo. El ARN queda en SSM (`/adogtame/<stage>/ops/github-deploy-role-arn`) y cada repo lo lee como variable `AWS_DEPLOY_ROLE_ARN`.
- **Presupuesto y alarmas (`infra/ops.ts`, ADO-19)**, solo desde `dev` porque son de toda la cuenta y no cuestan (2 presupuestos y 10 alarmas gratis): presupuesto mensual `adogtame-monthly` de USD 15 con avisos al 50, 80 y 100 % (real) al tema SNS `adogtame-budget-alerts` (ARN en `/adogtame/ops/alerts-topic-arn`). Tres alarmas hacia ese tema: errores de Lambda (>= 10 en 5 min), *throttles* de Lambda (>= 5 en 5 min) y mensajes en las colas de mensajes fallidos (DLQ) de `dev`. Las DLQ se buscan al desplegar: vuelve a desplegar la infraestructura si agregas o renombras una.

Decisiones: [`adog_ARCH.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-docs/blob/main/agent/instruments/adog_ARCH.md).

## Ambientes

| Stage | Dominio | WAF | Aurora |
|---|---|---|---|
| `dev` | https://dev.adogtame.vieerr.xyz | No | Sí (0 ACU) |
| `prod` | https://adogtame.vieerr.xyz | Desactivado | No, hasta que se necesite |

## Uso

Desplegar primero este repo y luego `adogtame-web` y los microservicios.

```bash
npm install
npm run deploy:dev
npm run deploy:prod
npm run db:bootstrap -- dev   # crea las bases auth y dogs (se puede repetir)
```

Después de crear el cluster, cada microservicio crea sus tablas con `npm run db:migrate` y `npm run db:seed` en su repositorio.

### Apagar o regenerar la base

- **Apagar:** quitar la etapa de `DATABASE_STAGES` y desplegar. Se borra el cluster con sus datos; el costo queda en 0.
- **Regenerar:** volver a agregarla, desplegar, correr `db:bootstrap` y las migraciones y el *seed* de cada servicio.

## Ramas

`main` (producción), `dev` (integración) y `testing` (pruebas).

Requiere el perfil de AWS `bier-personal`.

## Alertas por correo

El tema no tiene suscriptores hasta que se agregue un correo. Dos opciones:

```bash
# A) suscribir ahora (llega un correo de confirmación de AWS)
aws sns subscribe --profile bier-personal --region us-east-1 \
  --topic-arn arn:aws:sns:us-east-1:842675972105:adogtame-budget-alerts \
  --protocol email --notification-endpoint TU_CORREO

# B) dejarlo en SSM y que el despliegue de infra lo suscriba
aws ssm put-parameter --profile bier-personal --region us-east-1 \
  --name /adogtame/ops/alert-email --type String --value TU_CORREO
npm run deploy:dev
```

En ambos casos hay que abrir el correo de AWS y confirmar la suscripción.

## Retención de registros

`npm run logs:retention` pone 14 días de retención a los grupos de registro de las Lambda de `dev` (`--dry` solo lista). Es idempotente; vuelve a ejecutarlo cuando se desplieguen funciones nuevas.

## CI/CD de este repo

`.github/workflows/ci.yml`: instala con `npm ci` y, al unir a `dev`, despliega `dev` con el rol OIDC. `prod` queda desactivado salvo que la variable `DEPLOY_PROD` valga `true`. Pruebas: ver [`TESTING.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-shared/blob/dev/TESTING.md).
