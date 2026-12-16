# Pruebas de extremo a extremo (dev)

Recorre los flujos que cruzan servicios (`adog_MS.md` §8) contra `https://dev.adogtame.vieerr.xyz/api/*`.

```bash
cd adogtame-infra
AWS_PROFILE=bier-personal npx tsx e2e/run.ts            # todos los flujos
AWS_PROFILE=bier-personal npx tsx e2e/run.ts F4 F6      # solo algunos (los usuarios necesarios se crean igual)
E2E_BASE=https://dev.adogtame.vieerr.xyz                # base alternativa
```

- Credenciales del administrador: `/home/vier/dev/adogtame/.secrets/dev-admin.txt` (líneas `correo:` y `contrasena:`). No se imprimen.
- Cada ejecución crea usuarios nuevos `e2e-<letra>-<marca>@example.com` (no se limpian: son cuentas de prueba en `dev`).
- SES está en *sandbox*: los enlaces de correo se leen de los registros de CloudWatch de las funciones `Events` de Auth
  (`enlace de correo (solo dev)`). Necesita credenciales de AWS con `logs:FilterLogEvents`.
- Se envía siempre `Origin: https://dev.adogtame.vieerr.xyz` en las peticiones que cambian datos (CSRF).
- Termina con código 1 si falla algún flujo.
