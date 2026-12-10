/**
 * Sites the user adds from the chat (add_site) or the CLI (`sites add`), kept in
 * their own file, never in the profile file an administrator may ship. They are
 * merged into the profiles at startup and can't replace or shadow a profile's sites.
 */
import { z } from 'zod';
import type { Config } from './config.ts';
import { newUserSite, UserSiteSchema, type Integration, type NamedSite, type Profiles } from './profiles.ts';
import { PrivateJsonFile } from './store.ts';

const FileSchema = z.object({ agents: z.record(z.string(), z.record(z.string(), z.unknown())) }).strict();
type UserSitesData = z.infer<typeof FileSchema>;

const file = (config: Config): PrivateJsonFile<UserSitesData> =>
  // Not in the credentials directory: its parent is the user's own config folder, which is left as it is.
  new PrivateJsonFile<UserSitesData>(config.userSitesFile, { tightenDir: false, maxBytes: 1024 * 1024 });

async function read(config: Config): Promise<UserSitesData> {
  const raw = await file(config).load();
  if (raw === undefined) return { agents: {} };
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${config.userSitesFile} is not a valid user sites file`);
  return parsed.data;
}

/**
 * Adds the user's sites to the profiles. Sites that no longer fit (the agent is gone,
 * refuses user sites, or a label or alias is now taken by the profile) are skipped.
 * Returns notes for the log.
 */
export async function mergeUserSites(config: Config, profiles: Profiles): Promise<string[]> {
  let data: UserSitesData;
  try {
    data = await read(config);
  } catch (err) {
    return [(err as Error).message];
  }
  const notes: string[] = [];
  for (const [agent, sites] of Object.entries(data.agents)) {
    const profile = profiles.integrations.get(agent);
    if (!profile) {
      notes.push(`${config.userSitesFile}: agent ${agent} is not in the profiles; its added sites are ignored`);
      continue;
    }
    for (const [label, input] of Object.entries(sites)) {
      try {
        addToProfile(profile, newUserSite(profile, label, input));
      } catch (err) {
        notes.push(`${config.userSitesFile}: site ${label} of agent ${agent} is ignored: ${(err as Error).message}`);
      }
    }
  }
  return notes;
}

/** Makes a checked site part of a loaded profile. */
export function addToProfile(profile: Integration, site: NamedSite): void {
  profile.namedSites!.set(site.label, site);
  if (!profile.sites.includes(site.label)) profile.sites.push(site.label);
}

/** Takes a site out of a loaded profile. */
export function removeFromProfile(profile: Integration, label: string): void {
  profile.namedSites?.delete(label);
  const at = profile.sites.indexOf(label);
  if (at >= 0) profile.sites.splice(at, 1);
  if (profile.defaultSite === label) delete profile.defaultSite;
}

/** Saves a site to the user's file, under the file's lock. */
export async function saveUserSite(config: Config, agent: string, site: NamedSite): Promise<void> {
  const store = file(config);
  const input: z.infer<typeof UserSiteSchema> = {
    url: site.url!,
    ...(site.description ? { description: site.description } : {}),
    ...(site.aliases.length ? { aliases: site.aliases } : {}),
    ...(site.tags.length ? { tags: site.tags } : {}),
  };
  await store.withLock(async () => {
    const data = await read(config);
    data.agents[agent] = { ...data.agents[agent], [site.label]: input };
    await store.save(data);
  });
}

/** Removes a site from the user's file; false when it wasn't there. */
export async function deleteUserSite(config: Config, agent: string, label: string): Promise<boolean> {
  const store = file(config);
  return store.withLock(async () => {
    const data = await read(config);
    const sites = data.agents[agent];
    if (!sites || !Object.hasOwn(sites, label)) return false;
    delete sites[label];
    if (!Object.keys(sites).length) delete data.agents[agent];
    await store.save(data);
    return true;
  });
}
