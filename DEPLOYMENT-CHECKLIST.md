# Deployment checklist

This checklist describes the first deployment of Flicker to Azure App Service, from the creation of the Azure resources to the final checks on the live site. Carry out the sections in the order given. Repeat sections 7 to 10 after significant changes.

The following are required:

- an Azure subscription in which you may create resources and assign roles, for example with the role **Owner**
- a copy of this repository in your own GitHub account, for example a fork
- [Git](https://git-scm.com/), [Node.js](https://nodejs.org/) 22 or later, and the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli)

On Windows, run the commands in PowerShell. The Azure commands follow Microsoft's documentation. The steps for the resources, the app settings, the connection to GitHub, the first deployment, the health check, the custom domain and the load test have been carried out on a live subscription. The commands for API keys and for the restart have not been tested there.

The commands contain the following sample values. Replace them with your own.

| Item | Sample value |
| --- | --- |
| Azure region | `australiaeast` |
| Resource group | `rg-flicker` |
| App Service plan | `plan-flicker` |
| Web app | `flicker-prod` |
| Identity used for the deployment | `id-flicker-deploy` |
| Address of the site | `https://secrets.example.com` |

## 1. Azure resources

- [ ] Sign in, and display the name of the current subscription:

  ```powershell
  az login
  az account show --query name
  ```

  If the web app is to be created in another subscription, select that subscription:

  ```powershell
  az account set --subscription "<name of the subscription>"
  ```

- [ ] Confirm that the runtime is available. The output must contain `NODE:26`.

  ```powershell
  az webapp list-runtimes --os linux --runtime node
  ```

- [ ] Create the resource group, the App Service plan and the web app. The name of the web app must be unique in Azure.

  ```powershell
  az group create --name rg-flicker --location australiaeast
  az appservice plan create --name plan-flicker --resource-group rg-flicker --sku B1 --is-linux
  az webapp create --name flicker-prod --resource-group rg-flicker --plan plan-flicker --runtime "NODE:26" --https-only true --basic-auth Disabled
  ```

  The option `--https-only true` redirects plain HTTP to HTTPS. The option `--basic-auth Disabled` switches off the deployment passwords of the web app. The GitHub workflow and the Azure CLI do not need them.

  The Basic plan B1 provides [one core and 1.75 GB of memory](https://learn.microsoft.com/answers/a/12329920). Do not use the Free plan F1. It stops the application when there are no requests, which deletes unread secrets.

- [ ] Switch on **Always On**, set the minimum TLS version, and switch off FTP and session affinity:

  ```powershell
  az webapp config set --name flicker-prod --resource-group rg-flicker --always-on true --min-tls-version 1.2 --ftps-state Disabled
  az webapp update --name flicker-prod --resource-group rg-flicker --client-affinity-enabled false
  ```

  With session affinity, App Service adds a cookie to the responses. The policies state that the site uses no cookies, and the smoke test in section 6 fails if the home page sets one.

- [ ] Confirm that the plan has exactly one instance. The output must be `1`.

  ```powershell
  az appservice plan show --name plan-flicker --resource-group rg-flicker --query sku.capacity
  ```

  Secrets are held in the memory of one process, and a second instance would not find them. For the same reason, do not configure automatic scaling.

## 2. App settings

The settings can be entered with the following commands or in the Azure portal under **Settings** > **Environment variables**. The Azure CLI displays the value `null` for every setting, although the values are saved. Every change restarts the application.

- [ ] Enter the details for the policy pages:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings "OPERATOR_NAME=Example Pty Ltd" CONTACT_EMAIL=privacy@example.com "JURISDICTION=New South Wales, Australia" "POLICY_EFFECTIVE_DATE=10 January 2027"
  ```

- [ ] Generate a random value for the signature of the bot check:

  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

  The output consists of 64 characters. Enter it as `ALTCHA_HMAC_SECRET`:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings ALTCHA_HMAC_SECRET=PASTE_THE_GENERATED_VALUE_HERE
  ```

  With a fixed value, a bot check that was started before a restart remains valid. Do not store the value in the repository.

- [ ] If senders are to be able to choose a lifetime of more than 24 hours, set the maximum lifetime in hours. The following command permits up to 7 days:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings MAX_SECRET_TTL_HOURS=168
  ```

- [ ] If the site is to display a "Buy me a coffee" button next to the theme button, enter the address of your donation page. The button is off by default:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings SUPPORT_URL=https://buymeacoffee.com/your-name
  ```

  To switch the button off again, delete the setting:

  ```powershell
  az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names SUPPORT_URL
  ```

  If the GitHub workflow is to apply the address, omit this step and create the variable `SUPPORT_URL` in section 5.

The remaining settings can normally keep their default values. They are described in the [README](README.md#configuration).

## 3. API keys

This section is required only if the API is to be offered. Without API keys, the API is switched off. The complete procedure, with sample values, is given in [the administrator's guide](docs/key-management.md).

- [ ] Create the vault, a plan, the first API key and a backup ([guide, sections 3 and 4](docs/key-management.md#3-preparation-of-the-administrators-computer)).
- [ ] Copy the keys file to the web app and configure the paths of the data files ([guide, section 5.2](docs/key-management.md#52-azure-app-service)).
- [ ] If the site is to display a page with the plans that are offered, switch on the API access page:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings API_ACCESS_PAGE=1
  ```

  The page requires a valid `CONTACT_EMAIL` and displays the plans that are marked as public.

- [ ] If access to the API is sold, add the prices, the terms of the plans and the refund policy to the Terms of Use (`public/legal/terms.html`), and obtain legal advice on the text.

The API keys are verified after the first deployment, in section 6.

## 4. Protection of production in GitHub

In a public repository, everyone can read the workflow and its logs. They contain no credentials, and pull requests from forks receive none. The following settings ensure that only the branch `main` can be deployed and that each deployment requires your approval. Complete this section before section 5, because the last step of section 5 enables the deployment.

Open the repository on GitHub and select **Settings**.

- [ ] Select **Environments** > `production`. If the environment is not listed, select **New environment**, enter the name `production`, and select **Configure environment**.
- [ ] Under **Deployment branches and tags**, choose **Selected branches and tags**. Select **Add deployment branch or tag rule**, choose the ref type **Branch**, enter the name `main`, and select **Add rule**. The page then displays "1 branch and 0 tags allowed".
- [ ] On the same page, select **Required reviewers**, add yourself, and select **Save protection rules**. Do not select **Prevent self-review**. With that option, you could not approve your own changes.

  Every change to `main` starts a deployment, including a change that affects only the documentation. Each deployment restarts the application and deletes unread secrets. With a required reviewer, the deployment waits for the approval for up to 30 days. In a private repository, required reviewers are available only with GitHub Enterprise.

- [ ] Select **Actions** > **General**. Under **Approval for running fork pull request workflows from contributors**, choose **Require approval for all external contributors**, and select **Save**. With the other two options, no approval is required from a person who has had a contribution merged.
- [ ] Select **Collaborators**. The list must contain only persons who are permitted to change production, because every person with write access can change the workflow.

## 5. Connection between GitHub and Azure

The workflow signs in to Azure with a managed identity. No password is stored. Azure accepts the token that GitHub issues for the environment `production` of the repository.

- [ ] Create the identity:

  ```powershell
  az identity create --name id-flicker-deploy --resource-group rg-flicker
  ```

  Note the values of `clientId`, `principalId` and `tenantId` in the output.

- [ ] Display the resource ID of the web app:

  ```powershell
  az webapp show --name flicker-prod --resource-group rg-flicker --query id --output tsv
  ```

  ```text
  /subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-flicker/providers/Microsoft.Web/sites/flicker-prod
  ```

- [ ] Assign the role **Website Contributor** to the identity. Enter the value of `principalId` after `--assignee-object-id` and the resource ID of the web app after `--scope`. The identity can then change this web app and no other resource.

  ```powershell
  az role assignment create --role "Website Contributor" --assignee-object-id 22222222-2222-2222-2222-222222222222 --assignee-principal-type ServicePrincipal --scope /subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-flicker/providers/Microsoft.Web/sites/flicker-prod
  ```

- [ ] Determine the subject, which is the text with which GitHub identifies the deployment in its token. It contains the names and the numeric IDs of the owner and of the repository:

  ```text
  repo:OWNER@OWNER-ID/REPOSITORY@REPOSITORY-ID:environment:production
  ```

  To find the IDs, open the address `https://api.github.com/repos/OWNER/REPOSITORY` in a browser. The first field `id` contains the ID of the repository. The field `id` within `owner` contains the ID of the owner. For the repository `ramuvr/flicker`, the subject is as follows:

  ```text
  repo:ramuvr@27629864/flicker@1412908393:environment:production
  ```

  GitHub uses this form for repositories that were created, renamed or transferred after 15 July 2026. For older repositories, the subject contains no IDs: `repo:OWNER/REPOSITORY:environment:production`.

- [ ] Create the federated credential with this subject:

  ```powershell
  az identity federated-credential create --name github-production --identity-name id-flicker-deploy --resource-group rg-flicker --issuer https://token.actions.githubusercontent.com --subject "repo:ramuvr@27629864/flicker@1412908393:environment:production" --audiences api://AzureADTokenExchange
  ```

- [ ] Display the ID of the subscription:

  ```powershell
  az account show --query id --output tsv
  ```

- [ ] On GitHub, select **Settings** > **Secrets and variables** > **Actions**. On the **Secrets** tab, select **New repository secret** and create the following secrets:

  | Name | Value |
  | --- | --- |
  | `AZURE_CLIENT_ID` | Value of `clientId` |
  | `AZURE_TENANT_ID` | Value of `tenantId` |
  | `AZURE_SUBSCRIPTION_ID` | ID of the subscription |

- [ ] If the workflow is to apply the address of your donation page, select **New repository variable** on the **Variables** tab. Create the variable `SUPPORT_URL` with the address as its value, for example `https://buymeacoffee.com/your-name`. Each deployment then changes the app setting of the same name if its value differs. The value `none` switches the button off.
- [ ] On the **Variables** tab, select **New repository variable** and create the variable `AZURE_WEBAPP_NAME` with the value `flicker-prod`. This variable enables the deployment.

Further information is available from Microsoft ([deployment with GitHub Actions](https://learn.microsoft.com/azure/app-service/deploy-github-actions), [subjects with IDs](https://learn.microsoft.com/entra/workload-id/workload-identities-github-immutable-subjects)) and from GitHub ([OpenID Connect reference](https://docs.github.com/actions/reference/security/oidc)).

## 6. First deployment

- [ ] On GitHub, select **Actions** > **Test and deploy** > **Run workflow**, choose the branch `main`, and select **Run workflow**.
- [ ] When the tests have finished, open the workflow run and select **Review deployments**, `production` and **Approve and deploy**.
- [ ] Do not change any settings of the web app, including the health check, until the workflow run has finished. App Service replaces the complete list of app settings with every change, so simultaneous changes can remove one another.
- [ ] Confirm that the workflow run was successful, including the step **Smoke test the deployed app**. The log of this step must end with a line of the following form:

  ```text
  Smoke test passed for https://flicker-prod.azurewebsites.net after 95 s
  ```

  The step checks the build ID in the response of `/healthz`, the home page, the Privacy Policy, the Content-Security-Policy header, the absence of cookies and a signed bot-check challenge. If the variable `SUPPORT_URL` exists, the step also checks the donation button. It repeats the checks for up to 10 minutes, because the previous version continues to answer until the new version has started. If the deployment has changed the app setting `SUPPORT_URL`, the application restarts twice, and the site can be unavailable for one to two minutes.
- [ ] If API keys have been installed, verify one of them ([guide, section 6](docs/key-management.md#6-verification-of-an-api-key)). Until the custom domain has been connected in section 8, use the default host name of the web app, for example `https://flicker-prod.azurewebsites.net`.
- [ ] If the API access page has been switched on, open it, for example at `https://flicker-prod.azurewebsites.net/api-access`. Check the plans, complete the form, and select **Prepare email**. A message to `CONTACT_EMAIL` must open in your email application.

If the workflow run fails, the following table describes the most likely causes.

| Failure | Cause and correction |
| --- | --- |
| The step `azure/login` reports the error `AADSTS700213` | The subject of the federated credential differs from the subject that GitHub presented. The log of the step displays the presented value after the words `subject claim`. Delete the federated credential in the Azure portal, and create it again with this value |
| The step **Test the deployment package** fails | The package cannot start or does not answer correctly. The live site has not been changed. If the log contains the words `Invalid configuration:`, correct the GitHub variable `SUPPORT_URL` |
| The step **Smoke test the deployed app** fails with the words `the new version is not answering` or `no valid answer` | The application has not started. In the Azure portal, open the web app and select **Monitoring** > **Log stream**. If the log contains the words `Invalid configuration:`, correct the setting that is named after them |
| The step **Smoke test the deployed app** fails with the words `the home page sets a cookie` | Session affinity is on. Switch it off with `az webapp update --name flicker-prod --resource-group rg-flicker --client-affinity-enabled false`, and run the workflow again |
| The step **Smoke test the deployed app** fails with the words `the address of the donation button is none` | The app setting `SUPPORT_URL` was removed by another change that was made during the workflow run. On the page of the workflow run, select **Re-run jobs** > **Re-run failed jobs**, and approve the deployment again. Do not change any settings in the meantime |

## 7. Health check

- [ ] In the Azure portal, open the web app and select **Monitoring** > **Health check**. Select the check box **Health check**, enter the path `/healthz` and select **Save**. The change restarts the application. According to a notice in the portal, this page is being moved to **Configuration**.

  The path returns status 200 only if the application can issue a bot-check challenge. With one instance, the health check is used for monitoring. Azure cannot direct requests to another instance, but it replaces an instance that has been unhealthy for one hour ([Microsoft Learn](https://learn.microsoft.com/azure/app-service/monitor-instances-health-check)).

- [ ] Optional: on the page **Health check**, select **Metrics** and create an alert rule. Azure then sends you a message when the health check fails.

## 8. Custom domain and certificate

- [ ] Connect the domain as described in the README under [Custom domain (Azure App Service)](README.md#custom-domain-azure-app-service). The Azure portal must display the domain as **Secured**. If visitors are to reach the site under the name with `www.` as well, connect both names.
- [ ] Enter the main host name. The application redirects requests over HTTP to HTTPS under this name. It also redirects pages that are opened under the same name with `www.` added or removed:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings PUBLIC_HOSTNAME=secrets.example.com
  ```

- [ ] If search engines are to list the home page, permit the listing. It is off by default, and all other pages remain excluded:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings SEARCH_INDEXING=1
  ```

  To end the listing, delete the setting:

  ```powershell
  az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names SEARCH_INDEXING
  ```

  The README describes the effect of the setting and the request to the search engine under [Search engines](README.md#search-engines).

## 9. Checks on the live site

- [ ] Carry out the following checks in a browser:

  | Action | Expected result |
  | --- | --- |
  | Create a secret, open the link in another browser, and select **Reveal secret** | The text is displayed. When the link is opened again, the page displays "Secret unavailable" |
  | Send a link with Microsoft Teams, Slack or Outlook, and then open it | The secret can be viewed. The link preview has not deleted it |
  | Enter the address of the site in an application that displays link previews, for example in a new post on LinkedIn | The preview displays the title "Flicker: share a secret once, then it's gone" and a picture. It requires the app setting `PUBLIC_HOSTNAME` |
  | Open `http://secrets.example.com/` | The browser is redirected to `https://secrets.example.com/` |
  | If the site has a second name with `www.`, replace the host name in the link to a secret with this name, and open the link | The browser is redirected to the main host name, and the secret can be revealed |
  | Select the theme button in the upper bar, and then reload the page | The page changes between the light and the dark theme. After it has been reloaded, it follows the setting of the device again |
  | If `SUPPORT_URL` is set, select **Buy me a coffee** in the upper bar | Your donation page opens in a new tab |
  | Select each policy in the footer | The policy opens in a new tab. It contains your details and no text such as "not configured" |
  | Open the list **Link expires after** | The list extends from 5 minutes to the maximum that you have set, and 24 hours is selected |
  | Leave the home page open for more than 10 minutes, enter a text, and select **Create link** | The link is created without an error message |
  | Copy 200,000 letters to the clipboard with the PowerShell command `"a" * 200000 \| Set-Clipboard`, paste them into the text field, and select **Create link** | The page displays "This text is too long. The limit is about 190 KB." The text field still contains the complete text |

- [ ] Check the security headers. On Linux and macOS, use `curl` instead of `curl.exe`.

  ```powershell
  curl.exe --head https://secrets.example.com/
  ```

  The first line must contain the status 200. The output must also contain `content-security-policy`, `strict-transport-security` and `x-frame-options: DENY`. It must not contain `set-cookie`. The value of `x-robots-tag` must be `all` if `SEARCH_INDEXING` is set, and `noindex, nofollow` otherwise.

## 10. Load and memory test

Tests on a local computer in October 2026 and on App Service in December 2026 gave the following results:

| Condition | Memory on the local computer | Memory on App Service, tier B1 |
| --- | --- | --- |
| Idle | 55 MB | About 105 MB |
| Full, with 100 MB of ciphertext | About 200 MB | About 220 MB |
| Highest value | 235 MB | 231 MB |

On the local computer, the highest value occurred during 100 simultaneous uploads of the largest size. Azure records the memory once a minute, so a shorter peak is not visible there.

The test can be repeated on your own site. It changes the app settings twice, and each change restarts the application. Carry it out before the site is opened to users or during planned maintenance.

- [ ] Raise the rate limit for the duration of the test, because all requests come from one computer:

  ```powershell
  az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings RATE_LIMIT_PER_MIN=100000
  ```

  The new value applies when the application has restarted, which can take a few minutes.

- [ ] Run the test in the folder of the repository:

  ```powershell
  npm ci
  node scripts/loadtest.js --url https://secrets.example.com --secrets 420 --concurrency 10 --read --hold 180
  ```

  Each secret requires a solved bot check, which takes about 1 to 2 seconds of computing time on your computer. The test therefore takes several minutes. The option `--hold 180` keeps the secrets in memory for 3 minutes before they are read, so that Azure records the memory of a full server.

- [ ] Compare the result with the following output. The server accepts 400 secrets of the largest size and refuses the others with status 503, because the memory for secrets is full. All 400 secrets can be read. The output also states the duration and the latency of the uploads. It must not contain the word `error`. If it contains `429`, the raised limit does not apply yet. In that case, repeat the test after a few minutes.

  ```text
  Create: {"201":400,"503":20}
  Secrets stay in memory for 180 s
  Read back: {"200":400}
  ```

- [ ] During the test, observe **Monitoring** > **Metrics** > **Memory working set** in the Azure portal. The highest value must be well below the memory of the plan, which is 1.75 GB for the tier B1.
- [ ] Remove the setting. The default value of 30 requests per minute then applies again.

  ```powershell
  az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names RATE_LIMIT_PER_MIN
  ```

- [ ] After a few minutes, confirm that the default value applies again. As long as the raised limit applies, the rate limit does not protect the site against a flood of requests.

  ```powershell
  node scripts/loadtest.js --url https://secrets.example.com --secrets 40 --size 1000 --concurrency 1
  ```

  The output must contain `429`. The numbers can differ from the following example:

  ```text
  Create: {"201":15,"challenge 429":25}
  ```

  If all 40 secrets are accepted, the raised limit still applies. Repeat the command after a few minutes.

## 11. Restart and rollback

- [ ] Create a link, restart the application, and open the link:

  ```powershell
  az webapp restart --name flicker-prod --resource-group rg-flicker
  ```

  The page displays "Secret unavailable". This is the expected behaviour, because secrets are held only in memory.

- [ ] Note the procedure for returning to an earlier version. On GitHub, select **Actions** > **Test and deploy**, open the last successful workflow run of the earlier version, and select **Re-run all jobs**. GitHub permits this for 30 days after the first run. As an alternative, revert the pull request that contains the fault, and merge the resulting pull request.

  Deployment slots, which exchange two versions without a new deployment, require the Standard plan or higher.
