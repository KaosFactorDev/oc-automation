# Guía de instalación — OC-Automation (Civiltech)

## ¿Qué es este software?

OC-Automation es la consola de gestión de Órdenes de Compra y Servicio de Civiltech. Corre en un
VPS con Docker: la consola web y el procesamiento de correos viven en contenedores, y todos los
usuarios entran por navegador. Los datos están en Postgres (ver el `README.md`).

El modelo anterior de instalación por equipo Windows (Node.js y Python en cada equipo, copia
maestra en OneDrive, `iniciar-erp.bat`, Tarea Programada con `instalar-tarea.ps1`) se retiró.

---

## Alta del sistema con Docker (VPS Linux)

El sistema se levanta **una sola vez** en un servidor VPS y todos los usuarios acceden por
navegador. El detalle técnico completo
(arquitectura de contenedores, qué hace cada servicio, cómo activar HTTPS cuando haya dominio
propio) está en el `README.md`, sección **"Despliegue en VPS con Docker"** — aquí va el checklist
de alta paso a paso.

### Qué se necesita antes de empezar

- Un VPS Linux (Debian/Ubuntu) con acceso SSH.
- El `.env` real con las credenciales corporativas (Azure, SharePoint, Gemini) — el mismo que ya
  usa el equipo central, no se crea uno nuevo.
- Un respaldo de la base Postgres si se está reponiendo un servidor existente
  (`respaldos/erp-AAAA-MM-DD.sql.gz`). En un servidor nuevo, `data/local.db` se genera solo:
  guarda las sesiones y el mapeo de tesorería, nada que haya que trasladar.

### Paso 1 — Instalar Docker en el VPS

Por SSH, en el VPS:
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER   # cerrar sesión y volver a entrar para que aplique
docker compose version          # debe mostrar una versión, confirma que quedó instalado
```
Abrir los puertos **80 y 443** en el firewall del VPS (y en el panel del proveedor si aplica) —
por ahí sirve la consola el reverse proxy compartido.

### Paso 2 — Crear el reverse proxy compartido (`edge-proxy`)

El reverse proxy (Caddy) no vive dentro del proyecto de oc-automation — es un mini-proyecto aparte
en el VPS, `~/edge-proxy/`, pensado para ser compartido por **cualquier** app que se despliegue en
ese servidor más adelante, no solo esta. Si ya existe en el VPS (porque ya se desplegó otra app ahí
antes), saltar este paso. Si es la primera vez:

```bash
docker network create edge

mkdir -p ~/edge-proxy && cd ~/edge-proxy
cat > docker-compose.yml <<'EOF'
services:
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    networks:
      - edge

networks:
  edge:
    external: true

volumes:
  caddy_data:
  caddy_config:
EOF

cat > Caddyfile <<'EOF'
:80 {
	reverse_proxy oc-automation-app:3001
}
EOF

docker compose up -d
```

Detalle completo (incluyendo cómo activar HTTPS con dominio propio y cómo agregar un proyecto
nuevo más adelante) en `README.md`, sección **"Reverse proxy compartido (`edge-proxy`)"**.

### Paso 3 — Llevar el código y la configuración al VPS

```bash
# Clonar el repositorio en el VPS
git clone https://github.com/KaosFactorDev/oc-automation.git oc-automation
cd oc-automation

# Desde el equipo que sí tiene el .env y el local.db reales, copiarlos al VPS:
scp .env           usuario@vps:/ruta/oc-automation/.env
scp data/local.db  usuario@vps:/ruta/oc-automation/data/local.db
```

Ya en el VPS, dar permisos de escritura al usuario del contenedor (corre con UID/GID fijo `10001`,
no como root):
```bash
sudo chown -R 10001:10001 data
```

> **Por qué ajustar los permisos:** la carpeta `data/` se monta directo desde el proyecto
> (`./data:/app/data`), no es un volumen aparte. Si el contenedor no puede escribir ahí, no puede
> crear ni abrir `local.db` y **nadie logra iniciar sesión**: la sesión se guarda en ese archivo.
>
> El admin inicial ya no depende de esto. `bootstrapAdmin()` pregunta a Postgres
> (`repoCatalogos.contarUsuarios()`) si la tabla `usuarios` está vacía, así que un `data/` en
> blanco no puede provocar un admin duplicado como pasaba cuando la decisión salía del caché.

### Paso 4 — Preparar la base de datos

Los datos del ERP viven en Postgres, en el servicio `db` del mismo `docker-compose.yml`. El
`.env` tiene que traer `POSTGRES_PASSWORD` y las cinco `ERP_DB_*`: sin la primera, `docker
compose` se niega a arrancar (está declarada obligatoria a propósito, para que la base no quede
sin contraseña por olvido).

```bash
docker compose up -d db          # solo la base
npm run db:esperar               # aguarda a que acepte conexiones
npm run db:push                  # aplica supabase/migrations
npm run db:clave                 # asigna la contraseña del rol erp_app
```

Si se está reponiendo un servidor, en vez de migrar sobre vacío hay que restaurar el respaldo.
El procedimiento —y el detalle de por qué los permisos del rol se van con el esquema— está en
[docs/operacion-base-de-datos.md](docs/operacion-base-de-datos.md).

### Paso 5 — Levantar los servicios

```bash
docker compose build
docker compose up -d
```

Esto levanta tres servicios (ver detalle en `README.md`):
- `db` — Postgres 17, la fuente de verdad. No publica puertos: solo lo alcanzan `app` y `mailer`
  por la red interna `datos`.
- `app` — la consola web, centralizada para todos. Se une
  a la red `edge` creada en el Paso 2 para que el reverse proxy compartido la pueda alcanzar.
- `mailer` — el procesamiento automático de correos según `deploy/crontab`, en horario laboral (L-V, 6:00am–6:55pm).

### Paso 6 — Verificar

```bash
docker compose ps                # los 3 servicios deben verse "Up" (db, healthy)
docker compose logs -f app       # confirma a qué base se conectó, sin errores
docker compose logs -f mailer    # confirma que el cron quedó programado
```

Y antes de darlo por bueno: dejar el respaldo nocturno en el cron del host (sección
"Respaldos" de [docs/operacion-base-de-datos.md](docs/operacion-base-de-datos.md)). Autoalojando
la base, un disco perdido sin respaldo se lleva las órdenes de compra de la empresa.

Abrir `http://<IP-del-VPS>/` en el navegador — debe cargar la consola.

> **Login por internet:** Microsoft OAuth exige `https://` en la URL de redirect para dominios
> públicos (solo permite `http://localhost`), así que el login completo no queda operativo hasta
> tener un dominio propio apuntando al VPS. Mientras tanto se puede probar por túnel SSH
> (`ssh -L 3001:localhost:3001 usuario@vps`) o Tailscale. El procedimiento para activar el dominio
> y HTTPS está documentado en el `README.md`.

### Qué no hace falta

- Instalar Node.js en el servidor: queda dentro de la imagen de Docker.
- Instalar algo en el equipo de cada usuario: todos comparten la misma consola en el VPS.

### Actualizar el sistema (modelo Docker)

```bash
git pull
docker compose build
docker compose up -d
```

El `.env` y el volumen de datos (`data/`) no se tocan durante la actualización.

---

## Integración con tesorería (Pagos Diarios)
*(Opcional. Solo se configura una vez, y solo el administrador)*

Permite que, sobre una OC ya aprobada, una persona envíe la solicitud de pago a
Pagos Diarios sin re-teclear los datos. El flujo **no es automático**: quien
envía confirma el proyecto —preseleccionado con el de KAOS de la OC— y escribe
el concepto, y queda registrado su correo en la solicitud. El desplegable sale
de la copia local de KAOS (`erp.proyectos_kaos`), así que hace falta haber
corrido `npm run kaos:sync` al menos una vez.

Si estas variables no están configuradas, la integración no aparece en la
consola (ni la columna "Tesorería" ni el botón). No hay nada que desactivar.

### Paso 1 — Crear el usuario en Supabase

En Supabase Studio del proyecto de Cash_Flow:

1. **Authentication → Users → Add user → Create new user**. Correo
   `oc-automation@thekaosfaktor.com` y una contraseña.
   **Marcar "Auto Confirm User"** — si el usuario queda sin confirmar, el login
   falla con `email_not_confirmed`.
2. **SQL editor** — asignar el rol (debe correr *después* de crear el usuario;
   si no existe, inserta 0 filas sin dar error):
   ```sql
   insert into public.user_roles (user_id, role)
   select id, 'solicitante' from auth.users
   where email = 'oc-automation@thekaosfaktor.com';
   ```
3. Verificar:
   ```sql
   select u.email, r.role
   from auth.users u
   left join public.user_roles r on r.user_id = u.id
   where u.email = 'oc-automation@thekaosfaktor.com';
   ```
   Debe salir una fila con `solicitante`. Si `role` sale null, el insert no
   corrió; si no sale nada, el usuario no existe o el correo quedó distinto.

El rol `solicitante` es lo que garantiza que la integración no pueda fijar banco
ni fecha de pago, ni crear nada como ya pagado.

### Paso 2 — Configurar el .env

Agregar al `.env` (los valores están en `.env.example`):

```
TESORERIA_URL=https://<project-ref>.supabase.co
TESORERIA_ANON_KEY=<anon / publishable key>
TESORERIA_EMAIL=oc-automation@thekaosfaktor.com
TESORERIA_PASSWORD=<contraseña>
```

**En producción el `.env` se edita directamente en el VPS.** El despliegue por
GitHub Actions lo excluye del rsync a propósito, así que editarlo en el
repositorio no tiene ningún efecto sobre el servidor:

```bash
ssh usuario@vps
cd /ruta/del/proyecto
nano .env
docker compose up -d   # recargar la configuración
```

La contraseña y el token nunca llegan al navegador: el front solo habla con las
rutas `/tesoreria/*` del propio ERP.

### Paso 3 — Verificar

En la pestaña de Órdenes de Compra debe aparecer una columna **Tesorería**. Al
abrir una OC aprobada, un botón **Enviar a tesorería**. Tras enviar, la columna
muestra el consecutivo de egreso (`CE-26070042`) y la solicitud aparece en Pagos
Diarios en estado `SOLICITUD`.

Si la columna no aparece, falta alguna de las cuatro variables o el contenedor
no se reinició. Si aparece pero el desplegable de proyectos sale vacío, revisar
los logs (`docker compose logs -f`) — casi siempre es el usuario sin confirmar o
sin el rol `solicitante`.

---

## Solución de problemas frecuentes

| Problema | Causa probable | Solución |
|---|---|---|
| "Error de autenticación" | El CLIENT_SECRET expiró | Pedir al administrador el nuevo valor y actualizar `.env` |
| La página no carga | Los contenedores no están arriba | `docker compose ps` y `docker compose logs app` en el VPS |
| Los precios sugeridos en una OC están desactualizados | Cache de 60 seg activo | Esperar 1 minuto y recargar |

Para más casos, ver la sección **"Solución de problemas"** del `README.md`.

---

## Notas importantes

- El procesamiento de correos de requerimiento corre **solo** en el contenedor `mailer` del VPS.
  Si se corre también en otro lugar, los mismos correos se procesarían dos veces.
