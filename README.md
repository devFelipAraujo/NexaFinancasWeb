# NexaFinanças Web

Aplicação web React + TypeScript para acompanhar, diretamente no navegador, os dados da planilha Google “Finanças do Felipe”. Esta primeira etapa implementa login Google e leitura do dashboard; não grava dados na planilha.

## Rodar localmente

Requisitos: Node.js 20.19+ ou 22.12+ e npm.

```powershell
npm install
npm run dev
```

Abra `http://localhost:5173`. O Client ID e o ID da planilha estão centralizados em [`src/config.ts`](./src/config.ts).

## Configuração do Google

1. No Google Cloud Console, abra o projeto `nexafinancas-517913` e confirme que a **Google Sheets API** está ativada.
2. Em **APIs e serviços → Credenciais**, edite o cliente OAuth do tipo **Aplicativo da Web**.
3. Em **Origens JavaScript autorizadas**, adicione:
   - `http://localhost:5173` para desenvolvimento;
   - `https://SEU-USUARIO.github.io` para produção no GitHub Pages.
4. Entre no app com a conta Google que tem acesso à planilha. O OAuth solicitará o escopo `https://www.googleapis.com/auth/spreadsheets`.

O acesso usa Google Identity Services e chamadas diretas do navegador para a Sheets API. O token permanece apenas em memória; não há backend, banco de dados, client secret, chave de API ou conta de serviço.

## GitHub Pages

O workflow de deploy e o caminho base do Vite serão configurados na fase de acabamento. Para preparar o repositório:

1. Crie um repositório público no GitHub com o nome desejado e envie os arquivos desta aplicação para a branch principal (`main`).
2. Na configuração do cliente OAuth, adicione também a origem `https://SEU-USUARIO.github.io` (sem o nome do repositório no final).
3. Quando o workflow de deploy for incluído, abra **Settings → Pages** no GitHub e selecione **GitHub Actions** como fonte de publicação.
4. A URL do site será `https://SEU-USUARIO.github.io/NOME-DO-REPOSITORIO/`. Antes de publicar, o caminho `/NOME-DO-REPOSITORIO/` deve ser configurado em `vite.config.ts`.

## Testes e build

```powershell
npm test
npm run build
```
