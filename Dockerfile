FROM node:22-alpine

# Create app directory
WORKDIR /usr/src/app

# Install app dependencies from the lockfile, production only
COPY package*.json ./

RUN npm ci --omit=dev

# Bundle app source
COPY . /usr/src/app

# Run as the unprivileged user the image ships with
USER node

CMD [ "bin/ialarm-mqtt", "-c", "/config" ]
