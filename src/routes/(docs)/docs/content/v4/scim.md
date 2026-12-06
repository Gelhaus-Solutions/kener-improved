---
title: SCIM Provisioning
description: Let your identity provider create, update and deactivate an organisation's users
---

With SCIM 2.0, your identity provider (authentik, Entra ID, Okta and others) keeps an organisation's users in Kener in step with its own: people are added when they are assigned, updated when they change, and deactivated when they leave. Users still sign in through the organisation's [OpenID Connect](/docs/v4/oidc) provider.

## Setup {#setup}

1. In **Manage → OpenID Connect**, set the organisation's **Issuer URL**. Provisioned users are linked to it, so their first sign-in lands on the account SCIM created.
2. In the **SCIM provisioning** card on the same page, click **Create token** and copy it. It is shown once.
3. In your identity provider, create a SCIM provider or application with:

| Setting        | Value                                     |
| -------------- | ----------------------------------------- |
| URL / Base URL | `https://<your-kener-domain>/api/scim/v2` |
| Authentication | Bearer token: the token from step 2       |

The token decides the organisation, so the same URL serves every organisation on the instance.

### authentik {#authentik}

Create a **SCIM Provider** with the URL and token above, add it as a backchannel provider to the application that holds your Kener OIDC provider, and keep the default property mappings. authentik sends its user's `uid` as `externalId`, which is also the default OIDC subject, so the accounts line up. If your OIDC provider uses another **Subject mode**, map `externalId` to the same value.

## What Kener does {#behaviour}

| Provider action           | In Kener                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Create user               | Creates the account with the OIDC default role and adds it to the organisation                                         |
| Update user               | Updates name, email and `userName`                                                                                     |
| Deactivate (`active` off) | Deactivates the person in this organisation and ends their sessions                                                    |
| Delete user               | Removes the person from the organisation and their roles in it; the account is deactivated, never deleted              |
| Groups                    | A group's name is looked up in the [group-to-role mappings](/docs/v4/oidc#group-role-mapping); members get those roles |

- **Accounts are matched only by issuer and subject.** A create whose `externalId` this organisation's issuer already knows links that account. A create whose email address belongs to another account is refused with `409`; Kener never links an account by email.
- **A person in several organisations** is deactivated or removed only in this one. Their account is deactivated as a whole only when this organisation is their only one. The instance owner's account is never deactivated.
- **Roles** given by hand, outside any mapping, are kept when groups change.
- Reactivating a user in **Manage → Users** also lifts a deactivation SCIM made in that organisation.

## Supported requests {#supported}

| Endpoint                                               | Methods                         |
| ------------------------------------------------------ | ------------------------------- |
| `/Users`, `/Groups`                                    | `GET` (list, filter), `POST`    |
| `/Users/{id}`, `/Groups/{id}`                          | `GET`, `PUT`, `PATCH`, `DELETE` |
| `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` | `GET`                           |

Filters take the form `attribute eq "value"` on `userName`, `externalId` and `emails.value` for users, and `displayName` for groups. Lists page with `startIndex` and `count` (at most 200). Bulk, sorting and ETags are not supported.

Every write is recorded in **Manage → Audit Log** with the actor `scim`.

## Troubleshooting {#troubleshooting}

| Response                              | Cause                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `401`                                 | The token is missing, mistyped, or was rotated or revoked                                             |
| `400` "no OIDC provider configured"   | Set the organisation's issuer URL first                                                               |
| `409` "Another account already uses…" | A different account holds that email address; change one of them, or remove the other account's email |
| `400` "externalId cannot change"      | The provider sent a different subject for an existing user; delete and re-create the user             |

## Related pages {#related-pages}

- [OpenID Connect](/docs/v4/oidc)
- [User Management](/docs/v4/user-management)
