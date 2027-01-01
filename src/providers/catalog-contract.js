const REQUIRED_METHODS = ['search', 'createPlayer'];

export function validateCatalogProvider(provider) {
    if (!provider || typeof provider.id !== 'string' || !provider.id.trim()) {
        throw new TypeError('У каталога должен быть стабильный id.');
    }
    if (!provider.name || typeof provider.name !== 'string') throw new TypeError('У каталога должно быть имя.');
    for (const method of REQUIRED_METHODS) {
        if (typeof provider[method] !== 'function') throw new TypeError(`Поставщик должен реализовать ${method}().`);
    }
    if (!provider.termsUrl || !provider.licensing ||
        !Array.isArray(provider.licensing.serviceTerritories) ||
        !Array.isArray(provider.licensing.publicPerformanceTerritories)) {
        throw new TypeError('Нужно явно описать условия сервиса и географию публичного исполнения.');
    }
    return provider;
}

export class CatalogRegistry {
    #providers = new Map();

    register(provider) {
        validateCatalogProvider(provider);
        if (this.#providers.has(provider.id)) throw new Error(`Поставщик ${provider.id} уже зарегистрирован.`);
        this.#providers.set(provider.id, provider);
        return () => this.#providers.delete(provider.id);
    }

    list() {
        return [...this.#providers.values()].map(({ id, name, termsUrl, licensing }) => ({
            id, name, termsUrl, licensing
        }));
    }

    get(id) {
        return this.#providers.get(id) || null;
    }

    supportsPublicPerformance(id, territory) {
        const provider = this.get(id);
        return Boolean(provider &&
            provider.licensing.serviceTerritories.includes(territory) &&
            provider.licensing.publicPerformanceTerritories.includes(territory));
    }
}
